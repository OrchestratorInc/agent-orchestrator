import { useSelectionSnapshot } from "./diffs/SelectionStableContent";
import type { FileAnnotationRange } from "../../shared/chat-file-reference";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Eye, FileCode2, GitCompareArrows, MessageSquarePlus, Pencil, Save, X } from "@/components/app-icons";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import type { ArtifactMenuAction, ArtifactMenuActions } from "../lib/artifact-menu";
import { EditProvider } from "@pierre/diffs/react";
import {
	sessionArtifactFileQueryOptions,
	sessionMemoryFileQueryKey,
	sessionWorkspaceFileQueryKey,
	sessionSourceFileQueryOptions,
	sessionSourceFileRevisionQueryOptions,
	updateSessionArtifactFile,
	updateSessionMemoryFile,
	updateSessionWorkspaceFile,
	type WorkspaceDiffScope,
	type WorkspaceFileDetail,
	type FilesSource,
} from "../hooks/useSessionWorkspaceFiles";
import { DRAW_WHOLE_CHARS } from "../hooks/useBlocksNearScreen";
import { usePierreFileHighlightReady } from "../hooks/usePierreFileHighlight";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { subscribeArtifactFileChanges } from "../lib/artifact-file-events";
import { subscribeWorkspaceFileChanges } from "../lib/workspace-file-events";
import { apiErrorCode } from "../lib/api-client";
import { cloudHostOrg, sessionUiKey } from "../lib/hosts";
import { cn } from "../lib/utils";
import { markFileViewerPerformance } from "../lib/file-viewer-performance";
import type { CloudErrorCopy } from "../lib/cloud-error-copy";
import { fileMediaKind, type FileMediaKind } from "../lib/file-media";
import { officeKind } from "../lib/office-files";
import { artifactDraft, beginArtifactDraftSave, discardArtifactDraft, keepArtifactDraft, settleArtifactDraftSave, useArtifactDraftsStore } from "../stores/artifact-drafts-store";
import { rememberedFileDisplayMode, useUiStore, type FileDisplayMode } from "../stores/ui-store";
import { isAbsoluteFileReference } from "../lib/workspace-file-path";
import { statusLabel, statusTone } from "../lib/workspace-file-status";
import {
	canSplitCompare,
	cancelFileAnnotations,
	FileAnnotationComposer,
	FileAnnotationSendBar,
	EmptyMessage,
	PanelMessage,
	ReviewDiffBody,
	RetryButton,
	type FileAnnotationModel,
} from "./WorkspaceDiffView";
import { BinaryArtifactPreview, formatBytes, ReadOnlyFileView } from "./ReadOnlyFileView";
import { FileMediaPreview } from "./FileMediaPreview";
import { OfficePreview } from "./office/OfficePreview";
import { WorkspaceEntryIcon } from "./WorkspaceEntryIcon";
import { AoDiffFile } from "./diffs/AoDiffFile";
import { AO_PIERRE_FILES_REVIEW_CSS } from "./diffs/pierreTheme";
import { useMainViewVisible } from "../lib/main-view-visibility";
import { AppBrowserLinkContext } from "./AppLink";
import { BrowserIcon } from "./icons";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { SwitchedMarkdownFileView } from "./markdown/SwitchedMarkdownFileView";
import { MarkdownEditor } from "./MarkdownEditor";
import { SvgFileView } from "./SvgFileView";
import { TableFileView } from "./TableFileView";
import { MermaidBlock } from "./chat/MermaidBlock";
import { isDelimitedTextPath } from "../lib/delimited-text";
import { VscodeGoToFileIcon } from "./icons/VscodeGoToFileIcon";
import { isMermaidPath, isSvgPath } from "../lib/image-files";
import { filePathBasename, splitFilePathSegments } from "../../shared/local-file";

export type FileViewMode = FileDisplayMode;
export type SaveFileEdit = () => Promise<true | CloudErrorCopy>;
export type FileOpenOptions = { annotationRange?: FileAnnotationRange; source?: FilesSource; previousPath?: string; center?: boolean; commitSha?: string; editing?: boolean; line?: number; mode?: FileViewMode; scope?: WorkspaceDiffScope };

const DEFAULT_FILES_SOURCE: FilesSource = { kind: "workspace" };

const createReviewEditor: EditorFactory<"feedback", undefined> = (editorType, options, editStateKey) =>
	new Editor(editorType, options, editStateKey);

/** Text the reader has: a cut one shows its first part, and one cut to nothing cannot be drawn. */
function hasText(detail: WorkspaceFileDetail): boolean {
	return !detail.deleted && !detail.binary && (!detail.contentTruncated || detail.content !== "");
}

function canRenderMarkdown(path: string, detail: WorkspaceFileDetail): boolean {
	return hasText(detail) && /\.(md|markdown)$/i.test(path);
}

function canRenderSvg(path: string, detail: WorkspaceFileDetail): boolean {
	return hasText(detail) && !detail.contentTruncated && isSvgPath(path);
}

function canRenderTable(path: string, detail: WorkspaceFileDetail): boolean {
	return hasText(detail) && isDelimitedTextPath(path);
}

function canRenderMermaid(path: string, detail: WorkspaceFileDetail): boolean {
	return hasText(detail) && !detail.contentTruncated && detail.content.length <= DRAW_WHOLE_CHARS && isMermaidPath(path);
}

function canRender(path: string, detail: WorkspaceFileDetail): boolean {
	return canRenderMarkdown(path, detail) || canRenderSvg(path, detail) || canRenderTable(path, detail) || canRenderMermaid(path, detail);
}

/** A cut text up to its last whole line. */
function wholeLines(content: string): string {
	return content.slice(0, content.lastIndexOf("\n") + 1) || content;
}

/** `show` draws the document editor, given the rendered view and how to draw a part of the file in it; `settle` saves what is typed there, and says whether all of it is in the file; `unsaved` says whether some of it is not. */
export type DocumentView = { show: (rendered: React.ReactNode, drawPart: (markdown: string) => React.ReactNode) => React.ReactNode; settle: () => Promise<boolean>; unsaved: () => boolean };

export function FileContentPane({
	onOpenInCenter,
	active = true,
	nothingToSelect = false,
	annotation: annotationProp,
	initialEditing = false,
	initialLine,
	annotationRange,
	initialMode = "diff",
	initialRequestKey = 0,
	commitSha,
	onDirtyChange,
	onUnsavedPath,
	onEdit,
	onSaveReady,
	onInitialLineConsumed,
	onContentReady,
	path,
	previousPath,
	rememberDisplayMode = false,
	sessionId,
	hostId,
	split,
	scope = "combined",
	source = DEFAULT_FILES_SOURCE,
	toolbarHost,
	menuActions,
	footerHost,
	onEditingChange,
	onLongCodeChange,
	draftKeys,
	documentView,
}: {
	annotation: FileAnnotationModel;
	onOpenInCenter?: (mode: FileViewMode) => void;
	active?: boolean;
	/** The tree beside this preview is empty: show nothing rather than ask for a selection. */
	nothingToSelect?: boolean;
	initialEditing?: boolean;
	initialLine?: number;
	annotationRange?: FileAnnotationRange;
	initialMode?: FileViewMode;
	initialRequestKey?: number;
	commitSha?: string;
	onDirtyChange?: (dirty: boolean) => void;
	onUnsavedPath?: (path: string | null) => void;
	onEdit?: () => void;
	onSaveReady?: (save: SaveFileEdit | null) => void;
	onInitialLineConsumed?: (requestKey: number) => void;
	onContentReady?: () => void;
	path: string | null;
	previousPath?: string;
	/** Restore the display mode picked in the toolbar when this pane remounts (centre file tabs). */
	rememberDisplayMode?: boolean;
	sessionId: string;
	hostId?: string;
	split: boolean;
	scope?: WorkspaceDiffScope;
	source?: FilesSource;
	/**
	 * A header the host renders, with the file name, for the mode and action
	 * buttons. When set, the pane renders those buttons into it and drops its own
	 * path row; null renders none until the host mounts.
	 */
	toolbarHost?: HTMLElement | null;
	/**
	 * Takes the mode and action buttons into the host's file menu instead of
	 * toolbarHost, which then shows only the edit's own Cancel and Save.
	 */
	menuActions?: ArtifactMenuActions;
	/**
	 * Where the feedback Send bar renders, outside the pane's scrolling content:
	 * a host that scales that content (the artifact zoom) would otherwise move
	 * a sticky bar along with it. Unset, the bar sticks to the pane's bottom.
	 */
	footerHost?: HTMLElement | null;
	/** Told whenever the file enters or leaves edit mode. */
	onEditingChange?: (editing: boolean) => void;
	/** Told whether the file shows as code that is drawn only near the screen, which cannot be scaled. */
	onLongCodeChange?: (long: boolean) => void;
	/** Where an artifact's unsaved edit is kept while no view shows it; unset, it goes with the pane. */
	draftKeys?: readonly string[];
	/** Shows an editable Markdown file in place of its rendered view. */
	documentView?: DocumentView;
	/**
	 * @deprecated Ignored: centre file tabs and the Files panel now share the
	 * compact toolbar (breadcrumb + status/counts, icon mode switches).
	 */
	toolbar?: "tabs" | "compact";
}) {
	const { t } = useTranslation();
	// An archived session's artifact takes no feedback: nothing starts or sends
	// a comment, none shows, and the buttons that would are not offered.
	const feedbackOff = (source.kind === "artifact" && source.noFeedback === true) || source.kind === "memory" || source.kind === "local";
	const annotation = useMemo<FileAnnotationModel>(() => feedbackOff
		? { ...annotationProp, targets: [], begin: () => {}, submit: async () => {} }
		: annotationProp, [annotationProp, feedbackOff]);
	// A comment already open on a file that no longer takes new ones is closed.
	// Memory panes share the annotation store by path, so never let a memory
	// pane cancel an open workspace comment on a same-named file.
	useEffect(() => {
		if (feedbackOff && path && source.kind !== "memory" && source.kind !== "local") cancelFileAnnotations(annotationProp, (target) => target.path === path);
	}, [annotationProp, feedbackOff, path, source.kind]);
	// The menu actions this render offers; published once it commits, and
	// withdrawn while loading, on an error, or when the pane goes away.
	const menuPublish = useRef<ArtifactMenuAction[]>([]);
	menuPublish.current = [];
	useLayoutEffect(() => {
		if (!menuActions) return;
		menuActions.current = menuPublish.current;
		return () => { menuActions.current = []; };
	});
	const queryClient = useQueryClient();
	const openInBrowser = useContext(AppBrowserLinkContext);
	const setFileDisplayMode = useUiStore((state) => state.setFileDisplayMode);
	const uiSessionId = sessionUiKey(sessionId,hostId);
 const displayModePath = source.kind === "snapshot" ? `${JSON.stringify(source)}:${path}` : source.kind === "memory" ? `memory:${source.rootId ?? ""}:${path}` : source.kind === "local" ? `local:${path}` : path;
	// A mode picked in the toolbar outlives the pane: switching sessions
	// unmounts it, and coming back should not drop Rich preview.
	const restoredMode = () =>
		(rememberDisplayMode ? rememberedFileDisplayMode(useUiStore.getState(), uiSessionId, displayModePath, initialRequestKey) : undefined) ?? initialMode;
	const [mode, setMode] = useState<FileViewMode>(restoredMode);
	// An artifact has one view: its initial mode, which editing replaces until
	// the edit is saved or cancelled. No display mode switch.
	const singleView = source.kind === "artifact";
	const [editing, setEditing] = useState(false);
	useEffect(() => onEditingChange?.(editing), [editing, onEditingChange]);
	const [draft, setDraft] = useState("");
	const [draftFingerprint, setDraftFingerprint] = useState("");
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState("");
	const [conflict, setConflict] = useState<{ draftFingerprint: string; newer: string }>();
	const overwriteFingerprint = editing && conflict?.draftFingerprint === draftFingerprint ? conflict.newer : undefined;
	// Warm syntax highlighting without withholding readable file contents.
	const sourceHighlightReady = usePierreFileHighlightReady(path);
	useEffect(() => {
		if (!path || source.kind !== "workspace" || commitSha) return;
		return subscribeWorkspaceFileChanges(sessionId, queryClient, hostId);
	}, [path, source.kind, commitSha, sessionId, queryClient, hostId]);
	const mediaArtifact = source.kind === "artifact" && Boolean(fileMediaKind(path ?? ""));
	const followsArtifactEvents = mediaArtifact && !source.cloud;
	useEffect(() => {
		if (!followsArtifactEvents || !active) return;
		return subscribeArtifactFileChanges(sessionId, queryClient, hostId);
	}, [active, followsArtifactEvents, hostId, queryClient, sessionId]);
	// A background refetch mid-selection would re-render the pane out from under
	// an active native text selection.
	const [selectionOrMenuActive, setSelectionOrMenuActive] = useState(false);
	const selectionPane = useRef<HTMLDivElement>(null);
	const selectionIdentity = JSON.stringify([sessionId, hostId, path, source, scope, commitSha, mode, editing, initialRequestKey, annotationRange?.requestKey]);
	// The daemon serves workspace files by relative path only. An absolute path
	// that reaches here was not inside the session, so say that rather than
	// sending a request that can only fail.
	const outsideWorkspace = source.kind === "workspace" && isAbsoluteFileReference(path ?? "");
	const queryResult = useQuery({
		...sessionSourceFileQueryOptions(sessionId, source, path ?? "", t(source.kind === "artifact" ? "files.error.loadArtifact" : "files.error.loadWorkspaceFile"), scope, commitSha, previousPath, hostId),
		// Remote hosts send no artifact events, so focus still refreshes their media.
		refetchOnWindowFocus: !mediaArtifact || Boolean(hostId),
		enabled: Boolean(path) && !outsideWorkspace && !selectionOrMenuActive,
	});
	const query = { ...queryResult, data: useSelectionSnapshot(selectionPane, queryResult.data, selectionIdentity) };
	const canReadLiveText = Boolean(path) && !fileMediaKind(path ?? "") && !outsideWorkspace && mode === "file" && !editing && !initialEditing && !selectionOrMenuActive && source.kind === "workspace" && !commitSha && (scope === "combined" || scope === "uncommitted" || scope === "unstaged" || scope === "untracked");
	const liveTextResult = useQuery({
		...sessionSourceFileRevisionQueryOptions({ path: path ?? "", scope, sessionId, hostId, side: "after", source }),
		enabled: canReadLiveText,
		staleTime: 5_000,
		refetchOnWindowFocus: true,
	});

	const liveText = { ...liveTextResult, data: useSelectionSnapshot(selectionPane, liveTextResult.data, selectionIdentity) };

 // Each annotation open must verify rows from this request's fresh source,
 // rather than a still-mounted pane's previous query cache.
	const annotationRequest = annotationRange ? JSON.stringify([hostId, sessionId, path, source, scope, commitSha, annotationRange.requestKey]) : undefined;
	const [annotationReadyRequest, setAnnotationReadyRequest] = useState<string>();
	const refreshGeneration = useRef(0);
	const refreshSource = useCallback(async () => {
		const generation = ++refreshGeneration.current;
		if (annotationRequest) setAnnotationReadyRequest(undefined);
		const results = await Promise.all([
			query.refetch({ cancelRefetch: false }).then(result => !result.isError),
			...(annotationRequest && canReadLiveText ? [liveText.refetch({ cancelRefetch: false }).then(result => !result.isError)] : []),
		]);
		if (generation === refreshGeneration.current && annotationRequest && active && !editing && !selectionOrMenuActive && results.every(Boolean)) {
			setAnnotationReadyRequest(annotationRequest);
		}
	}, [annotationRequest, active, editing, selectionOrMenuActive, canReadLiveText, query.refetch, liveText.refetch]);
	useEffect(() => {
		if (active && annotationRequest && !editing && !selectionOrMenuActive) void refreshSource();
		return () => { refreshGeneration.current++; };
	}, [active, annotationRequest, editing, selectionOrMenuActive, refreshSource]);
	const annotationReady = !annotationRange || (active && annotationReadyRequest === annotationRequest && !query.isFetching && (!canReadLiveText || !liveText.isFetching));

	const loaded = query.data;
	const cut = Boolean(loaded?.contentTruncated && !loaded.binary && !loaded.deleted && !loaded.imageMediaType);
	const readsMore = cut && !editing && (source.kind === "workspace" || source.kind === "pull_request" || source.kind === "snapshot") && !(mode === "diff" && loaded?.status !== "unmodified");
	// The file's own read stops early, since it can be edited; its revision read goes further.
	const moreTextOptions = sessionSourceFileRevisionQueryOptions({ commitSha, path: path ?? "", scope, sessionId, hostId, side: "after", source, workspaceVersion: loaded?.workspaceVersion });
	const moreText = useQuery({
		...moreTextOptions,
		// While a changed file is read again, its text stays in place; only the version, last in the key, may differ.
		placeholderData: (shown, previous) => source.kind === "workspace" && JSON.stringify(previous?.queryKey.slice(0, -1)) === JSON.stringify(moreTextOptions.queryKey.slice(0, -1)) ? shown : undefined,
		enabled: readsMore && !selectionOrMenuActive,
		refetchOnWindowFocus: true,
	});
	const readDetail = useMemo(() => {
		if (!loaded || !cut) return loaded;
		const more = readsMore && moreText.data?.exists && (moreText.data.content || !loaded.content) ? moreText.data : undefined;
		const read = more ? { ...loaded, binary: more.binary, content: more.content, contentTruncated: more.truncated, size: more.size } : loaded;
		return read.contentTruncated ? { ...read, content: wholeLines(read.content) } : read;
	}, [cut, loaded, moreText.data, readsMore]);
	const longCode = Boolean(readDetail && !editing && !readDetail.binary && readDetail.content.length > DRAW_WHOLE_CHARS && !(mode === "rendered" && canRender(path ?? "", readDetail)));
	useEffect(() => onLongCodeChange?.(longCode), [longCode, onLongCodeChange]);
	const countedLines = useRef({ content: "", count: 1 });

	const hasUnsavedChanges = Boolean(editing && query.data && draft !== query.data.content);
	useEffect(() => {
		if (path) markFileViewerPerformance("file-selected");
	}, [path]);
	useEffect(() => {
		if (!query.data) return;
		markFileViewerPerformance("file-header-painted");
		markFileViewerPerformance("file-content-painted");
	}, [query.data]);
	useEffect(() => {
		if (query.data && sourceHighlightReady) onContentReady?.();
	}, [onContentReady, query.data, sourceHighlightReady]);
	useEffect(() => {
		const kept = artifactDraft(draftKeys);
		setMode(kept ? "file" : restoredMode());
		setEditing(Boolean(kept) || (initialEditing && source.kind !== "snapshot" && source.kind !== "local"));
		setDraft(kept?.content ?? "");
		setDraftFingerprint(kept?.fingerprint ?? "");
		setConflict(undefined);
		setSaveError("");
	}, [commitSha, hostId, initialEditing, initialMode, initialRequestKey, path, rememberDisplayMode, scope, sessionId, source, uiSessionId,displayModePath]);
	const selectMode = (next: FileViewMode) => {
		setMode(next);
		if (rememberDisplayMode && path) setFileDisplayMode(uiSessionId, displayModePath!, next, initialRequestKey);
	};
	useEffect(() => {
		if (initialEditing && query.data && !draftFingerprint && !artifactDraft(draftKeys)) {
			setDraft(query.data.content);
			setDraftFingerprint(query.data.fileFingerprint ?? "");
		}
	}, [draftFingerprint, draftKeys, initialEditing, initialRequestKey, path, query.data]);
	const changeDraft = (content: string) => {
		setDraft(content);
		if (!draftKeys) return;
		const kept = artifactDraft(draftKeys);
		if (!kept && content === query.data?.content) return;
		keepArtifactDraft(draftKeys, { content, edit: kept?.edit ?? crypto.randomUUID(), fingerprint: kept?.fingerprint ?? (draftFingerprint || query.data?.fileFingerprint || "") });
	};
	const endEditing = useCallback(() => {
		setEditing(false);
		setDraft("");
		setDraftFingerprint("");
		setSaveError("");
		if (singleView) setMode(initialMode);
	}, [initialMode, singleView]);
	// A file sent in part, or too large to save, never opens for editing. An edit begun before it grew keeps its text.
	const cannotEdit = Boolean(loaded && (loaded.contentTruncated || loaded.editable === false));
	useEffect(() => {
		if (initialEditing && cannotEdit && !draftFingerprint && !artifactDraft(draftKeys)) endEditing();
	}, [cannotEdit, draftFingerprint, draftKeys, endEditing, initialEditing, initialRequestKey, path]);
	// Saved or cancelled in another view of the same artifact, the edit ends here too; saved while it went on, it goes on from the saved version.
	useEffect(() => {
		if (!draftKeys || !editing) return;
		return useArtifactDraftsStore.subscribe((state, previous) => {
			const before = artifactDraft(draftKeys, previous.drafts);
			const after = artifactDraft(draftKeys, state.drafts);
			if (before && !after) endEditing();
			else if (before && after && before.edit === after.edit && before.fingerprint !== after.fingerprint) setDraftFingerprint(after.fingerprint);
		});
	}, [draftKeys, editing, endEditing]);
	useEffect(() => {
		onDirtyChange?.(hasUnsavedChanges);
	}, [hasUnsavedChanges, onDirtyChange]);
	useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
	useEffect(() => {
		onUnsavedPath?.(hasUnsavedChanges ? path : null);
	}, [hasUnsavedChanges, onUnsavedPath, path]);
	useEffect(() => () => onUnsavedPath?.(null), [onUnsavedPath]);
	const mainViewVisible = useMainViewVisible();
	const saveEditing = useCallback(async (): Promise<true | CloudErrorCopy> => {
		const detail = query.data;
		const expectedFileFingerprint = draftFingerprint || detail?.fileFingerprint;
		if (source.kind === "snapshot" || source.kind === "local" || !path || !expectedFileFingerprint) return { summary: t("files.saveUnavailable"), retryable: false };
		const fileQueryKey = sessionArtifactFileQueryOptions(sessionId, path, source.kind === "artifact" ? source.rawUrl : undefined).queryKey;
		const draftSave = beginArtifactDraftSave(artifactDraft(draftKeys), draft, JSON.stringify([hostId, fileQueryKey]));
		setSaving(true);
		setSaveError("");
		try {
			if (source.kind === "artifact") {
				const saved = source.save
					? await source.save({ content: draft, expectedFileFingerprint, path })
					: await updateSessionArtifactFile({
						content: draft,
						expectedFileFingerprint,
						path,
						sessionId,
						hostId,
					});
				const outcome = settleArtifactDraftSave(draftSave, saved.fileFingerprint);
				if (outcome === "superseded") {
					await queryClient.invalidateQueries({ queryKey: fileQueryKey });
					return true;
				}
				queryClient.setQueryData(fileQueryKey, {
					...detail,
					content: draft,
					fileFingerprint: saved.fileFingerprint,
					size: saved.size,
				});
				if (outcome === "ended" && !artifactDraft(draftKeys)) endEditing();
				// The session's artifact list carries each file's modified time.
				await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
				return true;
			}
			if (source.kind === "memory") {
				const saved = await updateSessionMemoryFile({
					content: draft,
					expectedFileFingerprint,
					path,
					rootId: source.rootId,
					sessionId,
					hostId,
				});
				queryClient.setQueryData(sessionMemoryFileQueryKey(sessionId, path, hostId, source.rootId), saved);
				setEditing(false);
				setDraft("");
				setDraftFingerprint("");
				return true;
			}
			const saved = await updateSessionWorkspaceFile({
				content: draft,
				expectedFileFingerprint,
				path,
				sessionId,
				hostId,
			});
			queryClient.setQueryData(sessionWorkspaceFileQueryKey(sessionId, path, scope, commitSha, hostId), saved);
			await queryClient.invalidateQueries({
				predicate: ({ queryKey }) => queryKey[1] === (hostId ?? sessionId)
					&& (!hostId || queryKey[2] === sessionId) && [
					"session-workspace-files",
					"session-workspace-history",
					"session-workspace-tree",
					"session-workspace-search",
					"session-workspace-file-revision",
					"session-workspace-diffs",
					"files-review-end-of-file",
				].includes(String(queryKey[0])),
			});
			setEditing(false);
			setDraft("");
			setDraftFingerprint("");
			return true;
		} catch (error) {
			const errObj = error as { cause?: { code?: string }; code?: string; status?: number } | null;
			const cloudConflict = cloudHostOrg(hostId) !== undefined && error instanceof Error && apiErrorCode(error.cause) === "WORKSPACE_FILE_STALE";
			const code = errObj?.code ?? errObj?.cause?.code;
			const isConflict = cloudConflict || code === "WORKSPACE_FILE_STALE" || code === "ARTIFACT_FILE_STALE" || errObj?.status === 409;
			if (isConflict) {
				const refreshed = await query.refetch({ cancelRefetch: false }).catch(() => undefined);
				const newer = refreshed?.isError ? undefined : refreshed?.data?.fileFingerprint;
				if (newer && newer !== expectedFileFingerprint && cloudConflict) {
					setConflict({ draftFingerprint: expectedFileFingerprint, newer });
					const summary = t("files.overwriteChanged");
					setSaveError(summary);
					return { summary, retryable: false };
				}
				// Only here, not in the kept draft: a view opened later has not shown the conflict yet.
				if (newer) setDraftFingerprint(newer);
			}
			const summary = error instanceof Error ? error.message : t("files.saveError");
			setSaveError(summary);
			return { summary, retryable: true };
		} finally {
			setSaving(false);
		}
	}, [commitSha, draft, draftFingerprint, draftKeys, endEditing, path, query, queryClient, scope, sessionId, source, hostId, t]);
	const inFlightSave = useRef<Promise<true | CloudErrorCopy> | null>(null);
	const save = useCallback(() => {
		if (!hasUnsavedChanges) return Promise.resolve(true as const);
		if (overwriteFingerprint) return Promise.resolve({ summary: t("files.overwriteChanged"), retryable: false });
		inFlightSave.current ??= saveEditing().finally(() => { inFlightSave.current = null; });
		return inFlightSave.current;
	}, [hasUnsavedChanges, overwriteFingerprint, saveEditing, t]);
	useEffect(() => {
		onSaveReady?.(save);
		return () => onSaveReady?.(null);
	}, [onSaveReady, save]);
	useEffect(() => {
		if (!active || !editing || !mainViewVisible) return;
		const onSaveShortcut = (event: KeyboardEvent) => {
			if (
				event.key.toLowerCase() !== "s"
				|| (!event.metaKey && !event.ctrlKey)
				|| event.altKey
				|| event.shiftKey
			) return;
			event.preventDefault();
			void save();
		};
		window.addEventListener("keydown", onSaveShortcut, true);
		return () => window.removeEventListener("keydown", onSaveShortcut, true);
	}, [active, editing, mainViewVisible, save]);
	const allowOverwrite = overwriteFingerprint ? () => {
		setDraftFingerprint(overwriteFingerprint);
		setSaveError("");
	} : undefined;
	const saveErrorNode = saveError ? (
		<div className="flex items-center gap-2 border-t border-error/40 bg-error/10 px-3 py-2 text-xs text-error" role="alert">
			<p className="min-w-0 flex-1">{saveError}</p>
			{allowOverwrite ? <Button onClick={allowOverwrite} size="sm" variant="destructive-ghost">{t("files.allowOverwrite")}</Button> : null}
		</div>
	) : null;
	const refetch = refreshSource;
	const retryAction = <span data-file-annotation-retry={annotationRange?.requestKey}><RetryButton onClick={() => void refetch()} /></span>;

	if (!path) {
		// With no file in the tree either, the tree's empty-folder drawing is the only one.
		return nothingToSelect ? null : <EmptyMessage scene="selectFile" title={t("files.explorer.selectFile")} />;
	}
	if (outsideWorkspace) {
		return <PanelMessage>{t("files.error.outsideWorkspace")}</PanelMessage>;
	}
	if (annotationRange && canReadLiveText && liveText.error) {
		return <PanelMessage action={retryAction}>{liveText.error.message || t("chat.fileAnnotationLoadFailed")}</PanelMessage>;
	}
	// File navigation can paint live text independently of repository status.
	// Editing, annotations and comparison controls wait for their real metadata.
	if (canReadLiveText && !query.data && liveText.data?.exists && !liveText.data.binary && !liveText.data.truncated && mode === "file") {
		const revision = liveText.data;
		const preview: WorkspaceFileDetail = {
			sessionId, path, content: revision.content, size: revision.size, binary: false, deleted: false,
			contentTruncated: false, diff: "", diffTruncated: false, status: "unmodified", additions: 0, deletions: 0,
			fileFingerprint: revision.revision,
		};
		return <div ref={selectionPane} data-selection-toolbar-scope="" className="flex min-h-0 flex-1 flex-col overflow-auto">
			<div data-selection-toolbar-header="" data-solid-header="" className="sticky top-0 z-20 flex min-h-9 items-center gap-2 border-b border-border bg-background px-3 py-1 text-xs" title={path}>
				<WorkspaceEntryIcon className="size-icon-md" kind="file" name={path.split("/").pop() ?? path} />
				<span className="truncate">{path}</span>
			</div>
			<ReadOnlyFileView annotationRange={annotationRange} annotationReady={annotationReady} source={source} commitSha={commitSha} annotation={{ ...annotation, begin: () => {} }} detail={preview} sessionId={sessionId} hostId={hostId} scope={scope} onContentReady={onContentReady} revealLine={initialLine ? { line: initialLine, requestKey: initialRequestKey } : undefined} onRevealLineConsumed={onInitialLineConsumed} />
			{query.error ? <PanelMessage action={retryAction}>{query.error.message}</PanelMessage> : null}
		</div>;
	}

	if (query.isPending) {
		return <PanelMessage>{t("files.loadingDiff")}</PanelMessage>;
	}
	const cloudSessionUnavailable = ["SESSION_PAUSED", "SESSION_TERMINATED", "WORKER_UNAVAILABLE"].includes(apiErrorCode(query.error?.cause) ?? "");
	// A document being written in stays through a failed refresh.
	if (query.error && !((cloudSessionUnavailable || documentView) && query.data)) {
		return (
			<PanelMessage action={retryAction}>
				{query.error.message || t("files.error.loadFile")}
			</PanelMessage>
		);
	}
	if (!query.data) {
		return (
			<PanelMessage action={retryAction}>
				{t("files.error.loadFile")}
			</PanelMessage>
		);
	}

	const detail = readDetail ?? query.data;
	// A historical/staged view must never show the current worktree's media.
	// Cloud serves images only, not PDFs or video.
	const servedMedia = !cloudHostOrg(hostId) || fileMediaKind(path) === "image";
	const mediaKind = (source.kind === "snapshot" && fileMediaKind(path)==="image") || source.kind === "artifact" || (source.kind === "local" && !detail.deleted && detail.binary) || (source.kind === "workspace" && servedMedia && !commitSha && !detail.deleted && detail.binary && (scope === "combined" || scope === "uncommitted" || scope === "unstaged" || scope === "untracked"))
		? fileMediaKind(path) : undefined;
	const mediaOnly = Boolean(mediaKind && !detail.imageMediaType);
	const markdownAvailable = canRenderMarkdown(path, detail);
	const renderedAvailable = canRender(path, detail);
	const hasDisplayModeChoice = !singleView && !mediaOnly && (detail.status !== "unmodified" || renderedAvailable);
	const fileName = filePathBasename(path);
	const newerLiveText = canReadLiveText && !detail.contentTruncated && liveText.data?.exists && !liveText.data.binary && !liveText.data.truncated && liveText.dataUpdatedAt >= query.dataUpdatedAt && liveText.data.content !== detail.content;
	const displayDetail = newerLiveText ? { ...detail, content: liveText.data!.content, size: liveText.data!.size, fileFingerprint: liveText.data!.revision } : detail;
	// How many lines the file has, drawn or not: a comment on a later one is on a line since deleted.
	if (countedLines.current.content !== displayDetail.content) countedLines.current = { content: displayDetail.content, count: displayDetail.content.replace(/\n$/, "").split("\n").length };
	const lineCount = displayDetail.contentTruncated || displayDetail.binary ? undefined : countedLines.current.count;
	const editable = source.kind !== "snapshot" && source.kind !== "local" && !newerLiveText && !cut && detail.editable && Boolean(detail.fileFingerprint) && !(source.kind === "artifact" && source.readOnly);
	const effectiveMode =
		mediaOnly || (detail.status === "unmodified" && mode === "diff") || (mode === "rendered" && !renderedAvailable)
			? "file"
			: mode;
	const officePreview = source.kind === "artifact" && detail.binary && officeKind(path) !== undefined;
	const mediaPreview = (mediaKind || officePreview) && !editing && effectiveMode === "file";
	const retryMore = <span data-file-annotation-retry={annotationRange?.requestKey}><RetryButton onClick={() => void moreText.refetch({ cancelRefetch: false })} /></span>;
	const missingText = !readsMore ? null
		: moreText.isPending && moreText.isFetching ? <PanelMessage>{t("files.loading")}</PanelMessage>
		: !detail.content && (moreText.error || moreText.data?.exists === false) ? <PanelMessage action={retryMore}>{moreText.error?.message || t("files.error.loadFile")}</PanelMessage>
		: null;
	const cutNotice = cut && !missingText && effectiveMode !== "diff" && detail.contentTruncated && detail.content ? (
		<FirstPartNotice content={detail.content} size={detail.size} />
	) : null;
	const fileView = missingText ?? (
		<>
			{source.kind === "snapshot" && detail.deleted ? (
				<p className="px-3 py-1 text-caption text-muted-foreground" role="status" title={detail.compareBaseSha}>
					{t("files.previousVersionAt", { revision: detail.compareBaseSha?.slice(0, 12) ?? "base" })}
				</p>
			) : null}
			<CompleteFileView active={active} annotationRange={annotationRange} annotationReady={annotationReady && !(readsMore && moreText.isFetching)}
				annotation={newerLiveText ? { ...annotation, begin: () => {} } : annotation}
				detail={displayDetail}
				editing={editing && effectiveMode === "file" && !(cut && !draftFingerprint)}
				revealLine={initialLine ? { line: initialLine, requestKey: initialRequestKey } : undefined}
				onEditChange={changeDraft}
				draftKeys={draftKeys}
				onContentReady={onContentReady}
				onRevealLineConsumed={onInitialLineConsumed}
				scope={scope}
				sessionId={sessionId}
				commitSha={commitSha}
				hostId={hostId}
				source={source}
				markdownEditing={editing && markdownAvailable}
				mediaKind={mediaKind}
				version={detail.mediaVersion ?? (mediaKind === "image" ? query.dataUpdatedAt : detail.fileFingerprint || detail.size)}
			/>
		</>
	);

	const drawMarkdown = (content: string, presentation?: "part") => <SwitchedMarkdownFileView content={content} filePath={path} hostId={hostId} sessionId={sessionId} artifactOrigin={artifactOriginOf(source)} presentation={presentation} snapshotSource={source.kind === "snapshot" ? source : undefined} truncated={detail.contentTruncated} version={query.dataUpdatedAt} />;
	// One open with text the file does not have stays, also when the file can no longer be edited.
	const writesDocument = documentView !== undefined && markdownAvailable && (editable || documentView.unsaved());
	const renderedView = missingText ?? (markdownAvailable
		? writesDocument ? documentView.show(drawMarkdown(detail.content), (markdown) => drawMarkdown(markdown, "part")) : drawMarkdown(detail.content)
		: canRenderTable(path, detail) ? <TableFileView content={detail.content} cut={detail.contentTruncated} path={path} />
		: canRenderMermaid(path, detail) ? <div className="p-3"><MermaidBlock code={detail.content} /></div>
		: <SvgFileView content={detail.content} notes={source.kind === "artifact" && source.savedVersion === undefined} path={path} />);
	const beginEditing = async () => {
		if (onEdit) {
			onEdit();
			return;
		}
		let current = detail;
		if (writesDocument) {
			// The source opens with what was just typed in the document.
			if (!(await documentView.settle())) return;
			const saved = await query.refetch();
			if (saved.isError || !saved.data) return useUiStore.getState().showGlobalToast(t("files.error.loadArtifact"), undefined, "error");
			current = saved.data;
		}
		setMode("file");
		if (source.kind !== "memory") {
			cancelFileAnnotations(annotation, (target) => target.surface !== "review" && target.path === detail.path);
		}
		const kept = artifactDraft(draftKeys);
		setDraft(kept?.content ?? current.content);
		setDraftFingerprint(kept?.fingerprint ?? current.fileFingerprint ?? "");
		setConflict(undefined);
		setSaveError("");
		setEditing(true);
	};
	const cancelEditing = () => {
		if (draftKeys) discardArtifactDraft(draftKeys);
		endEditing();
	};
	const unsavedIndicator = hasUnsavedChanges && !onDirtyChange ? (
		<span
			aria-hidden="true"
			className="size-2 shrink-0 rounded-full bg-foreground"
			data-testid="unsaved-file-indicator"
		/>
	) : null;
	const wholeFileAnnotationTarget = annotation.targets.find((target) => target.surface !== "review"
		&& target.path === detail.path
		&& target.side === "file"
		&& target.line == null
		&& target.quote == null
		&& target.element == null);
	const compactModeButton = (mode: FileViewMode, label: string, icon: React.ReactNode) => (
		<Tooltip key={mode}>
			<TooltipTrigger asChild>
				<Button
					aria-label={label}
					aria-selected={effectiveMode === mode} data-active={effectiveMode === mode} role="tab"
					disabled={editing}
					onClick={() => selectMode(mode)}
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					{icon}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
	const pathSegments = splitFilePathSegments(detail.path);
	const directorySegments = pathSegments.slice(0, -1);
	const isAbsolutePath = directorySegments[0] === "";
	const realDirectories = isAbsolutePath ? directorySegments.slice(1) : directorySegments;
	const hasDirectory = directorySegments.length > 0;
	const directoryLabel = realDirectories.length > 2
		? `…/${realDirectories[realDirectories.length - 1]}`
		: realDirectories.length > 0
			? `${isAbsolutePath ? "/" : ""}${realDirectories.join("/")}`
			: "";
	// HTML has no Rich preview here: its rendered view is the session's Browser,
	// which serves the live workspace file, so not for a commit or deleted file.
	const browserPage = openInBrowser && source.kind === "workspace" && !commitSha && !detail.deleted && /\.html?$/i.test(detail.path);
	// Mode switches and file actions share one row and one gap.
	const toolbarActions = (
		<div className="flex shrink-0 items-center gap-0.5">
			{hasDisplayModeChoice ? (
				<div aria-label={t("files.fileDisplayMode")} className="flex shrink-0 items-center gap-0.5" role="tablist">
					{detail.status !== "unmodified" ? compactModeButton("diff", t("files.diff"), <GitCompareArrows aria-hidden="true" className="size-icon-sm" />) : null}
					{compactModeButton("file", t("files.fileView"), <FileCode2 aria-hidden="true" className="size-icon-sm" />)}
					{renderedAvailable ? compactModeButton("rendered", t("files.rendered"), <Eye aria-hidden="true" className="size-icon-sm" />) : null}
				</div>
			) : null}
			{browserPage ? (
				<Tooltip>
					<TooltipTrigger asChild><Button aria-label={t("inspector.openInAOBrowser")} className="text-muted-foreground hover:text-foreground" onClick={() => openInBrowser(detail.path)} size="icon-sm" type="button" variant="ghost"><BrowserIcon aria-hidden="true" className="size-icon-sm" /></Button></TooltipTrigger>
					<TooltipContent side="bottom">{t("inspector.openInAOBrowser")}</TooltipContent>
				</Tooltip>
			) : null}
   {onOpenInCenter ? <Tooltip><TooltipTrigger asChild><span tabIndex={editing ? 0 : undefined}><Button aria-label={t("files.openInCenter",{path:detail.path})} disabled={editing} onClick={()=>onOpenInCenter(effectiveMode)} size="icon-sm" type="button" variant="ghost"><VscodeGoToFileIcon aria-hidden="true" className="size-icon-sm"/></Button></span></TooltipTrigger><TooltipContent side="bottom">{editing ? t("files.finishEditingToOpen") : t("files.openInCenter",{path:detail.path})}</TooltipContent></Tooltip> : null}
			{editing ? (
				<div className="flex shrink-0 items-center gap-1">
					<Button aria-label={t("files.cancelEditing")} disabled={saving} onClick={cancelEditing} size="xs" type="button" variant="ghost"><X aria-hidden="true" className="size-icon-sm" />{t("files.cancelEditing")}</Button>
					<Button loading={saving} loadingLabel={t("settings.agentAccounts.saving")} aria-label={t("files.saveFile")} disabled={!hasUnsavedChanges || Boolean(overwriteFingerprint)} onClick={() => void save()} size="xs" type="button" variant="primary"><Save aria-hidden="true" className="size-icon-sm" />{t("files.saveFile")}</Button>
				</div>
			) : (
				<div className="flex shrink-0 items-center gap-0.5">
					{editable ? (
						<Tooltip>
							<TooltipTrigger asChild><Button aria-label={t("files.editFile")} onClick={() => void beginEditing()} size="icon-sm" type="button" variant="quiet"><Pencil aria-hidden="true" className="size-icon-sm" /></Button></TooltipTrigger>
							<TooltipContent side="bottom">{t("files.editFile")}</TooltipContent>
						</Tooltip>
					) : source.kind === "snapshot" ? (
      <Tooltip><TooltipTrigger asChild><span tabIndex={0}><Button aria-label={t("files.editFile")} disabled size="icon-sm" type="button" variant="ghost"><Pencil aria-hidden="true" className="size-icon-sm"/></Button></span></TooltipTrigger><TooltipContent side="bottom">{t("files.readOnlySnapshot")}</TooltipContent></Tooltip>
     ) : null}
     {feedbackOff ? null : <Tooltip>
						<TooltipTrigger asChild>
							<Button
								aria-label={t("files.addFeedback")}
								disabled={Boolean(newerLiveText)}
								onClick={() => annotation.begin({ path: detail.path, previousPath: detail.previousPath, side: "file", scope, surface: "focused", workspaceVersion: detail.workspaceVersion, fileFingerprint: detail.fileFingerprint })}
								size="icon-sm"
								type="button"
								variant="quiet"
							>
								<MessageSquarePlus aria-hidden="true" className="size-icon-sm" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="bottom">{t("files.addFeedback")}</TooltipContent>
					</Tooltip>}
				</div>
			)}
		</div>
	);
	if (menuActions) {
		menuPublish.current = [
			...(hasDisplayModeChoice ? [
				...(detail.status !== "unmodified" ? [{ id: "diff" as const, label: t("files.diff"), icon: <GitCompareArrows aria-hidden="true" /> }] : []),
				{ id: "file" as const, label: t("files.fileView"), icon: <FileCode2 aria-hidden="true" /> },
				...(renderedAvailable ? [{ id: "rendered" as const, label: t("files.rendered"), icon: <Eye aria-hidden="true" /> }] : []),
			].map(({ id, label, icon }) => ({
				id: `mode:${id}`, label, icon, disabled: editing, mode: { checked: effectiveMode === id }, onSelect: () => selectMode(id),
			})) : []),
			...(!editing && editable ? [{ id: "edit", label: t("files.editFile"), icon: <Pencil aria-hidden="true" />, onSelect: () => void beginEditing() }] : []),
			...(!editing && !feedbackOff ? [{
				id: "feedback",
				label: t("files.addFeedback"),
				icon: <MessageSquarePlus aria-hidden="true" />,
				disabled: Boolean(newerLiveText),
				onSelect: () => annotation.begin({ path: detail.path, previousPath: detail.previousPath, side: "file", scope, surface: "focused", workspaceVersion: detail.workspaceVersion, fileFingerprint: detail.fileFingerprint }),
			}] : []),
		];
	}
	const sendBar = footerHost !== undefined
		? (footerHost ? createPortal(<FileAnnotationSendBar annotation={annotation} surface="focused" />, footerHost) : null)
		: <FileAnnotationSendBar annotation={annotation} className="sticky bottom-0 z-20" surface="focused" />;
	// With a file menu, the header keeps only an edit's own Cancel and Save.
	const headerActions = menuActions ? (editing ? (
		<div className="flex shrink-0 items-center gap-1">
			<Button aria-label={t("files.cancelEditing")} disabled={saving} onClick={cancelEditing} size="xs" type="button" variant="ghost"><X aria-hidden="true" className="size-icon-sm" />{t("files.cancelEditing")}</Button>
			<Button loading={saving} loadingLabel={t("settings.agentAccounts.saving")} aria-label={t("files.saveFile")} disabled={!hasUnsavedChanges || Boolean(overwriteFingerprint)} onClick={() => void save()} size="xs" type="button" variant="primary"><Save aria-hidden="true" className="size-icon-sm" />{t("files.saveFile")}</Button>
		</div>
	) : null) : toolbarActions;
	const compactTabs = toolbarHost !== undefined ? (toolbarHost && headerActions ? createPortal(headerActions, toolbarHost) : null) : (
		<div data-selection-toolbar-header="" data-solid-header="" className="sticky top-0 z-20 flex min-h-9 items-center gap-2 border-b border-border bg-background px-3 py-1">
			<nav aria-label={t("files.filePath")} className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" title={detail.path}>
				<WorkspaceEntryIcon className="size-icon-md shrink-0" kind="file" name={fileName} />
				<span className="flex min-w-0 items-center overflow-hidden text-xs">
					{hasDirectory ? (
						<span className="flex min-w-0 shrink-999 items-center overflow-hidden text-muted-foreground">
							{directoryLabel ? <span className="min-w-0 truncate">{directoryLabel}</span> : null}
							<span aria-hidden="true" className="shrink-0 px-1 text-passive">/</span>
						</span>
					) : null}
					<span className="min-w-0 shrink truncate text-foreground">{fileName}</span>
				</span>
				{unsavedIndicator}
				{detail.status !== "unmodified" ? (
					<span className="ml-1.5 flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
						{statusLabel[detail.status] ? <span className={cn("font-semibold", statusTone[detail.status])}>{statusLabel[detail.status]}</span> : null}
						<span className="text-success">+{detail.additions}</span>
						<span className="text-error">−{detail.deletions}</span>
					</span>
				) : null}
			</nav>
			{toolbarActions}
		</div>
	);
	// Both the Files panel and a centre file tab use the compact icon toolbar.
	// Whole-file feedback opens in the page flow right under it, not over the code.
	const toolbarNode = (
		<>
			{compactTabs}
			{wholeFileAnnotationTarget ? <FileAnnotationComposer annotation={annotation} target={wholeFileAnnotationTarget} /> : null}
		</>
	);

	if (detail.status !== "unmodified") {
		const fallback = (
			<ReviewDiffBody
				annotation={annotation}
				detail={query.data}
				detailLoadedAt={query.dataUpdatedAt}
				emptyFallback={
					!detail.binary && !detail.contentTruncated && !detail.deleted && detail.content ? (
						<ReadOnlyFileView annotationRange={annotationRange} annotationReady={annotationReady} source={source} commitSha={commitSha} annotation={annotation} detail={detail} hostId={hostId} scope={scope} sessionId={sessionId} />
					) : undefined
				}
				filePath={path}
				onActiveSelectionChange={setSelectionOrMenuActive}
				sessionId={sessionId}
				hostId={hostId}
				split={split && canSplitCompare(detail.status)}
				wrap
			/>
		);
		return (
			<div ref={selectionPane} data-selection-toolbar-scope="" className={cn("relative min-w-0", mediaPreview && "flex h-full min-h-0 flex-col")}>
				{toolbarNode}
				{cutNotice}
				<EditProvider createEditor={createReviewEditor}>
				{effectiveMode === "diff" ? (
					<AoDiffFile annotationRange={annotationRange} annotationReady={annotationReady}
						annotation={annotation}
						detail={query.data}
						fallback={fallback}
						onActiveSelectionChange={setSelectionOrMenuActive}
						scope={scope}
						sessionId={sessionId}
						split={split && canSplitCompare(detail.status)}
						commitSha={commitSha}
						hostId={hostId}
						source={source}
						// Files panel preview: the compact toolbar already shows the name
						// and counts, and its filler gutters sit on the canvas.
						extraCSS={AO_PIERRE_FILES_REVIEW_CSS}
						hideFileHeader
					/>
				) : effectiveMode === "rendered" && renderedAvailable ? (
					renderedView
				) : (
					<div className="contents">{fileView}</div>
				)}
				</EditProvider>
				{saveErrorNode}
				{sendBar}
			</div>
		);
	}
	return (
		<div ref={selectionPane} data-selection-toolbar-scope="" className={cn("relative min-w-0", mediaPreview && "flex h-full min-h-0 flex-col")}>
			{toolbarNode}
			{cutNotice}
			<EditProvider createEditor={createReviewEditor}>
			<div className="contents" data-artifact-find-content="" data-file-line-count={lineCount} data-artifact-find-unavailable={detail.contentTruncated ? "partial" : (detail.binary && !mediaKind || mediaKind && mediaKind !== "pdf" || effectiveMode === "rendered" && canRenderSvg(path, detail)) ? "unavailable" : undefined}>{effectiveMode === "rendered" && renderedAvailable ? renderedView : fileView}</div>
			</EditProvider>
			{saveErrorNode}
			{sendBar}
		</div>
	);
}

function artifactOriginOf(source: FilesSource): string | undefined {
	if (source.kind !== "artifact") return undefined;
	if (source.artifactRoot) return source.artifactRoot.replace(/\/+$/, "");
	if (!source.rawUrl) return undefined;
	try {
		return new URL(source.rawUrl).origin;
	} catch {
		return undefined;
	}
}

function FirstPartNotice({ content, size }: { content: string; size: number }) {
	const { t } = useTranslation();
	const shown = formatBytes(new Blob([content]).size);
	return (
		<p className="border-b border-border bg-warning/10 px-3 py-1.5 text-xs text-warning" role="status">
			{size > 0 ? t("files.showingFirstPart", { shown, size: formatBytes(size) }) : t("files.showingFirstPartOnly", { shown })}
		</p>
	);
}

function CompleteFileView({ active = true, annotationReady = true, annotationRange, annotation, commitSha, detail: fileDetail, draftKeys, editing, markdownEditing = false, mediaKind, onContentReady, onEditChange, onRevealLineConsumed, revealLine, scope, sessionId, hostId, source, version }: { active?: boolean; annotationReady?: boolean; annotationRange?: FileAnnotationRange; annotation: FileAnnotationModel; commitSha?: string; detail: WorkspaceFileDetail; draftKeys?: readonly string[]; editing: boolean; markdownEditing?: boolean; mediaKind?: FileMediaKind; onContentReady?: () => void; onEditChange: (content: string) => void; onRevealLineConsumed?: (requestKey: number) => void; revealLine?: { line: number; requestKey: number }; scope: WorkspaceDiffScope; sessionId: string; hostId?: string; source: FilesSource; version: number | string }) {
	const { t } = useTranslation();
	// An open editor owns its text: a newer version of the file read behind it must not replace what is typed.
	const openedKey = editing ? JSON.stringify([hostId, sessionId, fileDetail.path]) : "";
	const opened = useRef<{ key: string; text?: Pick<WorkspaceFileDetail, "content" | "fileFingerprint"> }>({ key: "" });
	if (opened.current.key !== openedKey) {
		const kept = artifactDraft(draftKeys);
		opened.current = {
			key: openedKey,
			text: !editing ? undefined : kept
				? { content: kept.content, fileFingerprint: `draft:${crypto.randomUUID()}` }
				: { content: fileDetail.content, fileFingerprint: fileDetail.fileFingerprint },
		};
	}
	const detail = { ...fileDetail, ...opened.current.text };
	const needsRevision = !mediaKind && source.kind !== "artifact" && (source.kind !== "snapshot" || detail.contentTruncated) && source.kind !== "memory" && source.kind !== "local" && detail.deleted && !detail.imageMediaType;
	const revision = useQuery({
		...sessionSourceFileRevisionQueryOptions({ commitSha, path: detail.path, scope, sessionId, hostId, side: "before", source, workspaceVersion: detail.workspaceVersion }),
		enabled: needsRevision,
	});
	const office = source.kind === "artifact" && detail.binary && !editing ? officeKind(detail.path) : undefined;
	if (office && source.kind === "artifact") {
		const local = !hostId && !source.cloud;
		return <OfficePreview fallback={<BinaryArtifactPreview local={local} path={detail.path} sessionId={sessionId} />} key={`${sessionId}:${detail.path}`} kind={office} local={local} path={detail.path} sessionId={sessionId} size={detail.size} source={source} version={version} />;
	}
	if (mediaKind && !editing) return <FileMediaPreview active={active} hostId={hostId} kind={mediaKind} mediaUrl={detail.mediaUrl} path={detail.path} sessionId={sessionId} source={source} side={detail.deleted ? "before" : "after"} version={version} />;
	if (needsRevision && revision.isPending && revision.isFetching) return <PanelMessage>{t("files.loading")}</PanelMessage>;
	const retryRevision = <span data-file-annotation-retry={annotationRange?.requestKey}><RetryButton onClick={() => void revision.refetch({ cancelRefetch: false })} /></span>;
	if (needsRevision && revision.error) return <PanelMessage action={retryRevision}>{revision.error.message}</PanelMessage>;
	if (needsRevision && revision.data) {
		if (!revision.data.exists) return <PanelMessage action={retryRevision}>{t("files.error.loadFile")}</PanelMessage>;
		const cut = revision.data.truncated && !revision.data.binary;
		const content = cut ? wholeLines(revision.data.content) : revision.data.content;
		return (
			<>
			{cut && content ? <FirstPartNotice content={content} size={revision.data.size} /> : null}
			<ReadOnlyFileView annotationRange={annotationRange} annotationReady={annotationReady && !revision.isFetching} source={source} commitSha={commitSha}
				annotation={annotation}
				detail={{
					...detail,
					binary: revision.data.binary,
					content,
					contentTruncated: revision.data.truncated,
					deleted: false,
					size: revision.data.size,
				}}
				editing={editing}
				onContentReady={onContentReady}
				onEditChange={onEditChange}
				onRevealLineConsumed={onRevealLineConsumed}
				revealLine={revealLine}
				sessionId={sessionId}
				hostId={hostId}
				side="before"
				scope={scope}
			/>
			</>
		);
	}
	if (markdownEditing) return <MarkdownEditor filePath={detail.path} onChange={onEditChange} value={detail.content} />;
	return <ReadOnlyFileView annotationRange={annotationRange} annotationReady={annotationReady} source={source} commitSha={commitSha} annotation={annotation} detail={detail} side={detail.deleted ? "before" : "after"} editing={editing} imageUrl={artifactImageUrl(source, version)} onContentReady={onContentReady} onEditChange={onEditChange} onRevealLineConsumed={onRevealLineConsumed} revealLine={revealLine} scope={scope} sessionId={sessionId} hostId={hostId} />;
}

// An artifact image loads from its raw URL. The load time joins the URL so a
// rewritten image refetches instead of showing the cached bytes.
function artifactImageUrl(source: FilesSource, version: number | string): string | undefined {
	if (source.kind !== "artifact" || !source.rawUrl) return undefined;
	try {
		const url = new URL(source.rawUrl);
		url.searchParams.set("v", String(version));
		return url.toString();
	} catch {
		return undefined;
	}
}
