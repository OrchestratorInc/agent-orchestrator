import { useLatestCallback } from "../hooks/useStable";
import { useSelectionSnapshot } from "./diffs/SelectionStableContent";
import { mediaCrossOrigin } from "../lib/file-media";
import { fileReferenceSource } from "../lib/file-reference-source";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { FileAnnotationRange } from "../../shared/chat-file-reference";
import { useFileAnnotationReveal } from "./diffs/useFileAnnotationReveal";
import { useTranslation } from "react-i18next";
import { Virtualizer, type FileContents, type LineAnnotation } from "@pierre/diffs";
import { File, VirtualizerContext } from "@pierre/diffs/react";
import { getApiBaseUrl } from "../lib/api-client";
import { useAskInChat } from "../lib/chat-context-bus";
import { DRAW_WHOLE_CHARS } from "../hooks/useBlocksNearScreen";
import { usePartlyDrawnFind, type PartlyDrawnText } from "../hooks/usePartlyDrawnFind";
import { scrollParent } from "../lib/scroll-parent";
import { useHostConnection } from "../hooks/useHostConnection";
import { useHostMediaSrc } from "../hooks/useHostMediaSrc";
import { sessionUiKey } from "../lib/hosts";
import type { WorkspaceDiffScope, WorkspaceFileDetail } from "../hooks/useSessionWorkspaceFiles";
import { useUiStore } from "../stores/ui-store";
import { FileAnnotationComposer, fileAnnotationKey, LineFeedbackButtonControl, PanelMessage, type ActiveFileAnnotationTarget, type FileAnnotationModel } from "./WorkspaceDiffView";
import { AO_PIERRE_SURFACE_CSS, PIERRE_HIGHLIGHTER } from "./diffs/pierreTheme";
import { SelectionAskButton } from "./diffs/SelectionAskButton";
import { codeReference, selectedCodeText, useCodeSelection } from "./diffs/useCodeSelection";
import { usePersistentGutterUtility } from "./diffs/usePersistentGutterUtility";
import { useOpenSessionArtifacts } from "../hooks/useEditorHandoff";
import { filePathBasename } from "../../shared/local-file";
import { openLocalFileInDefaultApp } from "../lib/open-default-app";
import { fileManagerName } from "./ArtifactActionsMenu";
import { Button } from "./ui/button";

/** How long a revealed line stays marked, matching the chat and settings focus highlights. */
export const REVEALED_LINE_HIGHLIGHT_MS = 2_000;

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function workspaceRawImageUrl(sessionId: string, path: string, side: "before" | "after", hostId?: string, remoteBaseUrl?: string): string | undefined {
	const base = hostId ? remoteBaseUrl : getApiBaseUrl();
	if (base === undefined) return undefined;
	const query = new URLSearchParams({ path, side });
	return `${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/workspace/file/blob?${query}`;
}

const CODE_LINE_PX = 20;

function codeRows(container: HTMLElement | null): HTMLElement[] {
	return Array.from(container?.querySelector("diffs-container")?.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []);
}

/** Draws only the lines of long code near the screen of the scroller around `root`. */
function useLinesNearScreen(root: RefObject<HTMLElement | null>, long: boolean): Virtualizer | undefined {
	const virtualizer = useMemo(() => long ? new Virtualizer() : undefined, [long]);
	useLayoutEffect(() => {
		if (!root.current || !virtualizer) return;
		virtualizer.setup(scrollParent(root.current) as HTMLElement);
		return () => virtualizer.cleanUp();
	}, [root, virtualizer]);
	return virtualizer;
}

// Renders an untouched (unmodified) workspace file: an agent didn't write
// this one, so there's no diff to show, just its current content. Binary and
// oversized files with no text sent short-circuit before any tokenization is attempted.
export function ReadOnlyFileView({
	annotation,
	annotationRange,
 annotationReady = true,
	detail: incomingDetail,
	editing = false,
	onContentReady,
	onEditChange,
	onRevealLineConsumed,
	revealLine,
	scope = "combined",
	source = { kind: "workspace" },
	commitSha,
	sessionId,
	hostId,
	imageUrl,
	side = "after",
}: {
	annotation: FileAnnotationModel;
	annotationRange?: FileAnnotationRange;
 annotationReady?: boolean;
	detail: WorkspaceFileDetail;
	editing?: boolean;
	onContentReady?: () => void;
	onEditChange?: (content: string) => void;
	onRevealLineConsumed?: (requestKey: number) => void;
	revealLine?: { line: number; requestKey: number };
	scope?: WorkspaceDiffScope;
	source?: import("../hooks/useSessionWorkspaceFiles").FilesSource;
	commitSha?: string;
	sessionId: string;
	hostId?: string;
	/** Where to load an image file from, when not the workspace blob route (an artifact's raw URL). */
	imageUrl?: string;
	side?: "before" | "after";
}) {
	const { t } = useTranslation();
	const { baseUrl: remoteBaseUrl } = useHostConnection(hostId);
	const resolvedTheme = useUiStore((state) => state.resolvedTheme);
	const containerRef = useRef<HTMLDivElement>(null);
	const selectionIdentity = JSON.stringify([sessionId, hostId, incomingDetail.path, source, scope, commitSha, side, editing, annotationRange?.requestKey]);
	const detail = useSelectionSnapshot(containerRef, incomingDetail, selectionIdentity);
	const annotationReveal=useFileAnnotationReveal(containerRef,editing ? undefined : annotationRange, {ready:annotationReady,contentKey:detail.content});
	const pendingRevealRef = useRef(revealLine);
	const consumedRevealRequestKeysRef = useRef(new Set<number>());
	// The line a reveal brought into view, marked briefly so the eye lands on it.
	const [highlightedLine, setHighlightedLine] = useState<number | null>(null);
	const editorInstanceId = useId();
	const edit = useRef({ editing: false, count: 0 });
	if (edit.current.editing !== editing) edit.current = { editing, count: edit.current.count + 1 };
	const gutterHover = usePersistentGutterUtility(containerRef);
	const long = !editing && !detail.binary && detail.content.length > DRAW_WHOLE_CHARS;
	const virtualizer = useLinesNearScreen(containerRef, long);
	// Moves toward a line that is not drawn: its place is an estimate, so the render that follows tries again.
	const scrollTowardLine = useCallback((line: number) => {
		const rows = codeRows(containerRef.current);
		const nearest = line < Number(rows[0]?.dataset.line) ? rows[0] : rows.at(-1);
		const away = line - Number(nearest?.dataset.line);
		if (containerRef.current && away) scrollParent(containerRef.current).scrollTop += away * CODE_LINE_PX;
	}, []);
	const findText = useMemo<PartlyDrawnText | null>(() => {
		if (!long) return null;
		const lines = detail.content.split("\n");
		return {
			count: lines.length,
			texts: (part) => [lines[part]!],
			drawn: () => codeRows(containerRef.current).map((row) => [Number(row.dataset.line) - 1, row] as const),
			show: (part) => scrollTowardLine(part + 1),
		};
	}, [detail.content, long, scrollTowardLine]);
	usePartlyDrawnFind(containerRef, findText, detail.contentTruncated);
	const revealRequestedLine = useCallback(() => {
		const target = pendingRevealRef.current;
		if (!target) return;
		if (consumedRevealRequestKeysRef.current.has(target.requestKey)) {
			pendingRevealRef.current = undefined;
			return;
		}
		const diffsContainer = containerRef.current?.querySelector("diffs-container");
		const line = diffsContainer?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${target.line}"]`);
		if (!line) {
			if (findText && target.line <= findText.count) scrollTowardLine(target.line);
			return;
		}
		line.scrollIntoView({ block: "center" });
		setHighlightedLine(target.line);
		consumedRevealRequestKeysRef.current.add(target.requestKey);
		pendingRevealRef.current = undefined;
		onRevealLineConsumed?.(target.requestKey);
	}, [findText, onRevealLineConsumed, scrollTowardLine]);
	useEffect(() => {
		if (!revealLine || consumedRevealRequestKeysRef.current.has(revealLine.requestKey)) {
			pendingRevealRef.current = undefined;
			return;
		}
		pendingRevealRef.current = revealLine;
		const frame = requestAnimationFrame(revealRequestedLine);
		return () => cancelAnimationFrame(frame);
	}, [revealLine?.line, revealLine?.requestKey, revealRequestedLine]);
	useEffect(() => {
		if (highlightedLine === null) return;
		const timer = window.setTimeout(() => setHighlightedLine(null), REVEALED_LINE_HIGHLIGHT_MS);
		return () => window.clearTimeout(timer);
	}, [highlightedLine]);
	// Highlighted code gets an "Ask in chat" button (or Cmd/Ctrl+L) while the
	// session has a Chat composer; in edit mode a selection belongs to the editor.
	const askInChat = useAskInChat(sessionId, hostId);
	const captureSource = fileReferenceSource(source, commitSha);
	// An unpublished artifact's selected lines open a note on them, for the session's chat box.
	const notesOnLines = Boolean(annotation.add) && source.kind === "artifact" && !editing;
	const codeSelection = useCodeSelection(containerRef, (selection) => notesOnLines ? beginRangeAnnotation(selection.range.start, selection.range.end, selectedCodeText(selection)) : captureSource ? askInChat?.({ ...codeReference(detail.path, selection, false), side: side === "before" ? "old" : "file", endSide: side === "before" ? "old" : "file", ...captureSource, scope: source.kind === "snapshot" ? "committed" : scope, previousPath: detail.previousPath, fileFingerprint: detail.fileFingerprint, workspaceVersion: detail.workspaceVersion }) ?? false : false, notesOnLines || (askInChat !== undefined && captureSource !== undefined && !editing && !detail.path.startsWith("../")));
	// Notes on lines open their box once the lines are selected, as notes on text do: no Ask in chat step.
	const { ask: askAboutSelection, source: selectionSource } = codeSelection;
	useEffect(() => {
		if (!notesOnLines) return;
		// A Shift+arrow selection grows while Shift is held: its box opens once Shift is let go.
		let extending = false;
		const open = () => {
			const current = selectionSource.get();
			if (current && !current.dragging && !extending) askAboutSelection();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Shift") extending = true;
		};
		const onKeyUp = (event: KeyboardEvent) => {
			if (event.key !== "Shift") return;
			extending = false;
			open();
		};
		// Focus leaving the window loses the key's release: Shift counts as let go.
		const onBlur = () => {
			extending = false;
		};
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("keyup", onKeyUp, true);
		window.addEventListener("blur", onBlur);
		open();
		const unsubscribe = selectionSource.subscribe(open);
		return () => {
			unsubscribe();
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("keyup", onKeyUp, true);
			window.removeEventListener("blur", onBlur);
		};
	}, [askAboutSelection, notesOnLines, selectionSource]);
	const annotationLine = annotationRange?.lines[0]?.newNo ?? annotationRange?.lines[0]?.oldNo;
	const reachedAnnotation = useRef<number | undefined>(undefined);
	const reachAnnotation = () => {
		if (!findText || !annotationRange || annotationLine == null || reachedAnnotation.current === annotationRange.requestKey) return;
		if (annotationLine > findText.count || codeRows(containerRef.current).some((row) => Number(row.dataset.line) === annotationLine)) reachedAnnotation.current = annotationRange.requestKey;
		else scrollTowardLine(annotationLine);
	};
	const onPostRender = useLatestCallback(() => {
		gutterHover.restoreAfterRender();
		onContentReady?.();
		revealRequestedLine();
		reachAnnotation();
		annotationReveal.reveal();
	});
	const image = useHostMediaSrc(hostId, detail.binary && detail.imageMediaType ? imageUrl ?? workspaceRawImageUrl(sessionId, detail.path, side, hostId, remoteBaseUrl) : undefined);
	const activeTargets = useMemo(
		() => annotation.targets.filter((target) => target.surface !== "review" && target.path === detail.path && target.side === "file" && target.line != null),
		[annotation.targets, detail.path],
	);
	// The same list until a box opens or closes: Pierre redraws its rows for a new one, which would drop a selection being dragged.
	// A range's box opens under its last line, and each carries its target's key: two can open under the same line.
	const lineAnnotations = useMemo<LineAnnotation<string>[] | undefined>(
		() => activeTargets.length > 0
			? activeTargets.map((target) => ({ lineNumber: target.endLine ?? (target.line as number), metadata: fileAnnotationKey(target) }))
			: undefined,
		[activeTargets],
	);
	if (detail.binary) {
		if (detail.imageMediaType) {
			return (
				<div className="grid place-items-center p-3">
					<img
						crossOrigin={mediaCrossOrigin(image.src)}
						alt={detail.path}
						className="max-h-[70vh] max-w-full object-contain"
						src={image.src}
					/>
				</div>
			);
		}
		return source.kind === "artifact"
			? <BinaryArtifactPreview key={`${sessionId}:${detail.path}`} path={detail.path} sessionId={sessionId} local={!hostId && !source.cloud} />
			: <BinaryFilePreview key={`${sessionId}:${detail.path}`} path={detail.path} sessionId={sessionId} local={!hostId && (source.kind === "workspace" || source.kind === "local") && Boolean(window.ao?.localFile)} />;
	}
	if (detail.contentTruncated && !detail.content) {
		return <PanelMessage>{t("files.explorer.tooLarge", { size: formatBytes(detail.size) })}</PanelMessage>;
	}
	const file: FileContents = {
		name: detail.path,
		contents: detail.content,
		cacheKey: source.kind === "local" && !editing
			? undefined
			: `${detail.fileFingerprint ?? detail.workspaceVersion ?? `${detail.path}:${detail.size}`}${long ? `:${detail.content.length}` : ""}`,
	};
	function beginRangeAnnotation(start: number, end: number, copyText?: string): boolean {
		const first = Math.min(start, end);
		const last = Math.max(start, end);
		const lines = detail.content.replace(/\n$/, "").split("\n");
		const target: ActiveFileAnnotationTarget = {
			path: detail.path,
			previousPath: detail.previousPath,
			side: "file",
			line: first,
			...(last > first ? { endLine: last } : {}),
			...(side === "before" ? { oldLine: first } : {}),
			lineKind: "context",
			lineText: lines.slice(first - 1, last).join("\n"),
			...(copyText ? { copyText } : {}),
			scope,
			surface: "focused",
			workspaceVersion: detail.workspaceVersion,
			fileFingerprint: detail.fileFingerprint,
		};
		// Selecting lines whose box is open keeps it, and what is written in it: begin would close it.
		const key = fileAnnotationKey(target);
		if (!annotation.targets.some((open) => fileAnnotationKey(open) === key && !open.restored)) annotation.begin(target);
		return true;
	}
	const beginLineAnnotation = (line: number) => {
		annotation.begin({
			path: detail.path,
			previousPath: detail.previousPath,
			side: "file",
			line,
			newLine: side === "after" ? line : undefined,
			oldLine: side === "before" ? line : undefined,
			lineKind: "context",
			lineText: detail.content.replace(/\n$/, "").split("\n")[line - 1] ?? "",
			scope,
			surface: "focused",
			workspaceVersion: detail.workspaceVersion,
			fileFingerprint: detail.fileFingerprint,
		});
	};
	const code = (
		<File<string>
			disableWorkerPool={typeof Worker === "undefined"}
			edit={editing}
			editStateKey={`${sessionUiKey(sessionId, hostId)}:${detail.path}:file:${editorInstanceId}:${edit.current.count}`}
			editorOptions={{
				onAttach: (editor) => requestAnimationFrame(() => editor.focus({ lineNumber: "first-visible" })),
				ownsVerticalViewport: true,
			}}
			file={file}
			lineAnnotations={lineAnnotations}
			selectedLines={annotationRange ? annotationReveal.selectedLines : highlightedLine === null ? null : { start: highlightedLine, end: highlightedLine }}
			options={{
				disableFileHeader: true,
				enableGutterUtility: true,
				lineHoverHighlight: "line",
				onPostRender,
				overflow: "wrap",
				preferredHighlighter: PIERRE_HIGHLIGHTER,
				theme: { dark: "github-dark", light: "github-light" },
				themeType: resolvedTheme,
				tokenizeMaxLength: 200_000,
				tokenizeMaxLineLength: 2_000,
				unsafeCSS: AO_PIERRE_SURFACE_CSS,
			}}
			renderAnnotation={(line) => {
				const target = activeTargets.find((open) => fileAnnotationKey(open) === line.metadata);
				// Pierre keys its slots by place: keyed by its target, a box never takes over another's text.
				return target ? <FileAnnotationComposer annotation={annotation} key={fileAnnotationKey(target)} target={target} /> : null;
			}}
			onEditChange={(event) => onEditChange?.(event.file.contents)}
			onEditComplete={() => "reject"}
			renderGutterUtility={(getHoveredLine) => (
				<LineFeedbackButtonControl gutter label={t("files.addFeedback")} onClick={() => {
					const line = getHoveredLine();
					if (line) beginLineAnnotation(line.lineNumber);
				}} />
			)}
		/>
	);
	return (
		<div
			className="ao-pierre-surface min-w-0 select-text"
			data-editing={editing || undefined}
			data-artifact-find-content=""
			onPointerLeave={gutterHover.onPointerLeave}
			onPointerMove={gutterHover.onPointerMove}
			ref={containerRef}
		>
			{virtualizer ? <VirtualizerContext.Provider value={virtualizer}>{code}</VirtualizerContext.Provider> : code}
			{annotationReveal.loading ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t("chat.fileAnnotationLoading")}</p>
			: annotationReveal.changed || annotationReveal.unverified ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t("chat.fileAnnotationChangedDuringOpen")}</p> : null}
			{notesOnLines ? null : <SelectionAskButton onAsk={codeSelection.ask} onDismiss={codeSelection.dismiss} source={codeSelection.source} />}
		</div>
	);
}

/** Opens a local artifact in the system's app for it; a failure shows as a toast. */
export function OpenInDefaultAppButton({ path, sessionId }: { path: string; sessionId: string }) {
	const { t } = useTranslation();
	const [opening, setOpening] = useState(false);
	const openDefault = async () => {
		setOpening(true);
		try {
			await openLocalFileInDefaultApp({ sessionId, path, root: "artifact" });
		} finally {
			setOpening(false);
		}
	};
	if (!window.ao?.localFile) return null;
	return (
		<Button size="sm" variant="secondary" disabled={opening} onClick={() => void openDefault()}>
			{t("files.openInDefaultApp")}
		</Button>
	);
}

/** An unsupported artifact still has a useful destination on its owning machine. */
export function BinaryArtifactPreview({ path, sessionId, local }: { path: string; sessionId: string; local: boolean }) {
	const { t } = useTranslation();
	const open = useOpenSessionArtifacts();
	const extension = /\.[^.]+$/.exec(filePathBasename(path))?.[0];
	return (
		<PanelMessage action={local ? (
			<div className="flex flex-col items-center gap-2">
				<div className="flex flex-wrap items-center justify-center gap-2">
					<OpenInDefaultAppButton path={path} sessionId={sessionId} />
					<Button size="sm" variant="secondary" disabled={open.isPending} onClick={() => open.mutate({ sessionId, path, targetId: "file-manager" })}>
						{t("artifacts.showIn", { name: fileManagerName() })}
					</Button>
				</div>
				{open.error ? <p role="alert" className="text-destructive">{open.error.message}</p> : null}
			</div>
		) : undefined}>
			{t(extension ? "files.previewUnavailableType" : "files.previewUnavailable", { type: extension })}
		</PanelMessage>
	);
}

/** An unsupported workspace or local binary file can still open in its OS default app on desktop. */
function BinaryFilePreview({ path, sessionId, local }: { path: string; sessionId: string; local: boolean }) {
	const { t } = useTranslation();
	const [openingDefault, setOpeningDefault] = useState(false);
	const openDefault = async () => {
		setOpeningDefault(true);
		try {
			await openLocalFileInDefaultApp({ sessionId, path });
		} finally {
			setOpeningDefault(false);
		}
	};
	return (
		<PanelMessage action={local ? (
			<Button size="sm" variant="secondary" disabled={openingDefault} onClick={() => void openDefault()}>
				{t("files.openInDefaultApp")}
			</Button>
		) : undefined}>
			{t("files.binaryUnavailable")}
		</PanelMessage>
	);
}
