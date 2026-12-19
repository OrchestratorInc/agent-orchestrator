import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider } from "@pierre/diffs/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageSquarePlus, Pencil, Save, X } from "@/components/app-icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cloudWorkspaceReviewFileQueryOptions, cloudWorkspaceReviewQueryKey, cloudWorkspaceReviewRevisionQueryOptions } from "../../hooks/useCloudWorkspaceReview";
import type { FileAnnotationRange } from "../../../shared/chat-file-reference";
import type { FilesSource, WorkspaceFileDetail } from "../../hooks/useSessionWorkspaceFiles";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpClient, CloudCpWorkspaceReviewFileResponse, CloudCpWorkspaceReviewScope, CloudCpWorkspaceReviewView } from "../../lib/cloud-cp";
import { parseUnifiedDiff } from "../../lib/diff-parser";
import { workspaceSelectionKey } from "../../lib/files-review-selection";
import type { FileAnnotationModel } from "../WorkspaceDiffView";
import { cancelFileAnnotations, FileAnnotationComposer, FileAnnotationSendBar, PanelMessage, RetryButton } from "../WorkspaceDiffView";
import { ReadOnlyFileView } from "../ReadOnlyFileView";
import { MarkdownFileView } from "../markdown/MarkdownFileView";
import { MarkdownEditor } from "../MarkdownEditor";
import { Button } from "../ui/button";
import { CloudErrorDetails } from "../CloudErrorDetails";
import { describeCloudError, type CloudErrorCopy } from "../../lib/cloud-error-copy";
import { CloudDiffFile } from "./CloudDiffFile";

export type CloudFileViewMode = "diff" | "file" | "rendered";
const createEditor: EditorFactory<"feedback", undefined> = (editorType, options, key) => new Editor(editorType, options, key);

function localDetail(detail: CloudCpWorkspaceReviewFileResponse): WorkspaceFileDetail {
	return { ...detail, status: detail.status === "copied" || detail.status === "untracked" ? "added" : detail.status, imageMediaType: undefined } as WorkspaceFileDetail;
}

export function CloudFileContentPane({
	active = true, annotation, annotationRange, baseUrl, chatReferences = true, client, commitSha, initialEditing = false, initialLine, initialMode = "diff", initialRequestKey = 0,
	onDirtyChange, onNeedsData, onSaveReady, orgId, path, ready = true, scope: requestedScope = "combined", sessionId, source, split, view,
}: {
	/** False while the view is kept mounted behind another tab: its save shortcut stays off. */
	active?: boolean;
	annotation: FileAnnotationModel;
	/** A chat reference's lines to reveal and highlight. */
	annotationRange?: FileAnnotationRange;
	baseUrl: string;
	/** Highlighted diff code can be added to the chat; off for a sibling repository's file, whose path is relative to it. */
	chatReferences?: boolean;
	client: CloudCpClient;
	commitSha?: string;
	initialEditing?: boolean;
	initialLine?: number;
	initialMode?: CloudFileViewMode;
	initialRequestKey?: number;
	onDirtyChange?: (dirty: boolean) => void;
	/** Called while the shown file has nothing read before and the workspace cannot answer yet. */
	onNeedsData?: () => void;
	onSaveReady?: (save: (() => Promise<true | CloudErrorCopy>) | null) => void;
	orgId: string;
	path: string | null;
	/** False while the session's workspace cannot answer yet (useCloudWorkspaceReady): reads wait, and what was read before stays. */
	ready?: boolean;
	scope?: CloudCpWorkspaceReviewScope;
	sessionId: string;
	/** What the file shows, for chat references: a branch's or PR's commits (with `view`), or (unset) the worktree. */
	source?: FilesSource;
	split: boolean;
	/** Reads the file from another branch or a PR instead of the worktree; it is read-only there. */
	view?: CloudCpWorkspaceReviewView;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [mode, setMode] = useState<CloudFileViewMode>(initialMode);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const [draftBaseline, setDraftBaseline] = useState<CloudCpWorkspaceReviewFileResponse>();
	// Answers the conflict on screen, so it is dropped whenever editing ends or
	// restarts: a later save must not silently overwrite from this old snapshot.
	const [incomingBaseline, setIncomingBaseline] = useState<CloudCpWorkspaceReviewFileResponse>();
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<(CloudErrorCopy & { needsRefresh?: boolean }) | null>(null);
	const draftInitializedRef = useRef(false);
	const inFlightSaveRef = useRef<Promise<true | CloudErrorCopy> | null>(null);
	// A view's commits are read as committed changes; the view names them, not a commit SHA.
	const scope = view ? "committed" : requestedScope;
	const fileCommitSha = view ? undefined : commitSha;
	const viewKey = view ? workspaceSelectionKey(view, view.commitShas ?? []) : "";
	// Another branch's, a PR's or a commit's file is read-only: an open request
	// asking for editing does not edit it, and nothing saves it to the worktree.
	const readOnly = Boolean(view) || Boolean(fileCommitSha);
	const startEditing = initialEditing && !readOnly;
	const query = useQuery({ ...cloudWorkspaceReviewFileQueryOptions({ client, baseUrl, orgId, sessionId, path: path ?? "", scope, commitSha: fileCommitSha, view }), enabled: Boolean(path) && ready });
	const detail = query.data;
	const waitingForFile = active && Boolean(path) && !ready && detail === undefined;
	useEffect(() => {
		if (waitingForFile) onNeedsData?.();
	}, [onNeedsData, waitingForFile]);
	const hasUnsavedChanges = Boolean(editing && draftBaseline && draft !== draftBaseline.content);
	useEffect(() => { setMode(initialMode); setEditing(startEditing); setDraft(""); setDraftBaseline(undefined); setIncomingBaseline(undefined); setSaveError(null); draftInitializedRef.current = false; }, [commitSha, initialMode, initialRequestKey, path, scope, startEditing, viewKey]);
	// A line asked for in the diff that no hunk shows opens in the file view instead, once per request.
	const lineFallbackRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!detail || initialMode !== "diff" || !initialLine || lineFallbackRef.current === initialRequestKey) return;
		lineFallbackRef.current = initialRequestKey;
		if (!parseUnifiedDiff(detail.diff).some((row) => row.newNo === initialLine)) setMode("file");
	}, [detail, initialLine, initialMode, initialRequestKey]);
	useEffect(() => { if (startEditing && detail && !draftInitializedRef.current) { setDraft(detail.content); setDraftBaseline(detail); draftInitializedRef.current = true; } }, [detail, initialRequestKey, startEditing]);
	useEffect(() => { onDirtyChange?.(hasUnsavedChanges); }, [hasUnsavedChanges, onDirtyChange]);
	useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
	const save = useCallback(() => {
		// A close requested mid-save answers with that save's outcome instead of a second write.
		if (inFlightSaveRef.current) return inFlightSaveRef.current;
		// Nothing to write: a file already saved (or never edited) must not be
		// written again with an empty draft and a stale fingerprint.
		if (!hasUnsavedChanges) return Promise.resolve(true as const);
		if (readOnly || !path || !detail || !draftBaseline?.fileFingerprint || saveError?.needsRefresh) return Promise.resolve(saveError ?? { summary: t("files.saveUnavailable"), retryable: false });
		const expectedFileFingerprint = draftBaseline.fileFingerprint;
		const run = (async (): Promise<true | CloudErrorCopy> => {
			setSaving(true); setSaveError(null);
			try {
				const result = await client.updateWorkspaceReviewFile(orgId, sessionId, { path, content: draft, expectedFileFingerprint });
				queryClient.setQueryData(cloudWorkspaceReviewFileQueryOptions({ client, baseUrl, orgId, sessionId, path, scope, commitSha: fileCommitSha, view }).queryKey, { ...detail, ...result });
				await queryClient.invalidateQueries({ queryKey: cloudWorkspaceReviewQueryKey(baseUrl, orgId, sessionId) });
				setEditing(false); setDraft(""); setDraftBaseline(undefined);
				return true;
			} catch (error) {
				const reason = { ...describeCloudError(error, t, t("files.saveError")), needsRefresh: error instanceof CloudCpError && error.code === "WORKSPACE_FILE_STALE" };
				setSaveError(reason);
				return reason;
			}
			finally { setSaving(false); inFlightSaveRef.current = null; }
		})();
		inFlightSaveRef.current = run;
		return run;
	}, [baseUrl, client, detail, draft, draftBaseline, fileCommitSha, hasUnsavedChanges, orgId, path, queryClient, readOnly, saveError, scope, sessionId, t, view]);
	useEffect(() => {
		onSaveReady?.(save);
		return () => onSaveReady?.(null);
	}, [onSaveReady, save]);
	useEffect(() => {
		if (!active || !editing) return;
		const shortcut = (event: KeyboardEvent) => { if (event.key.toLowerCase() === "s" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) { event.preventDefault(); if (hasUnsavedChanges) void save(); } };
		window.addEventListener("keydown", shortcut, true); return () => window.removeEventListener("keydown", shortcut, true);
	}, [active, editing, hasUnsavedChanges, save]);

	if (!path) return <PanelMessage>{t("files.explorer.selectFile")}</PanelMessage>;
	if (query.isPending) return <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (query.error || !detail) {
		const loadError = describeCloudError(query.error, t, t("files.error.loadFile"));
		return <PanelMessage action={<><RetryButton onClick={() => void query.refetch()} /><CloudErrorDetails detail={loadError.detail} /></>}>{loadError.summary}</PanelMessage>;
	}
	const renderedAvailable = !detail.deleted && !detail.binary && !detail.contentTruncated && /\.(md|markdown)$/i.test(path);
	const effectiveMode = detail.status === "unmodified" && mode === "diff" ? "file" : mode === "rendered" && !renderedAvailable ? "file" : mode;
	const wholeFileAnnotationTarget = annotation.targets.find((target) => target.surface !== "review" && target.path === path && target.side === "file" && target.line == null);
	const tabs = <div className="sticky top-0 z-20 flex min-h-9 items-center gap-2 border-b border-border bg-surface px-2 py-1">
		<div aria-label={t("files.fileDisplayMode")} className="flex items-center" role="tablist">
			{detail.status !== "unmodified" ? <Button aria-selected={effectiveMode === "diff"} data-active={effectiveMode === "diff"} role="tab" disabled={editing} onClick={() => setMode("diff")} size="sm" variant="ghost">{t("files.diff")}</Button> : null}
			<Button aria-selected={effectiveMode === "file"} data-active={effectiveMode === "file"} role="tab" disabled={editing} onClick={() => setMode("file")} size="sm" variant="ghost">{t("files.fileView")}</Button>
			{renderedAvailable ? <Button aria-selected={effectiveMode === "rendered"} data-active={effectiveMode === "rendered"} role="tab" disabled={editing} onClick={() => setMode("rendered")} size="sm" variant="ghost">{t("files.rendered")}</Button> : null}
		</div>
		{editing ? <div className="ml-auto flex gap-1"><Button aria-label={t("files.cancelEditing")} disabled={saving} onClick={() => { setEditing(false); setDraft(""); setSaveError(null); setIncomingBaseline(undefined); }} size="sm" variant="ghost"><X />{t("files.cancelEditing")}</Button><Button aria-label={t("files.saveFile")} loading={saving} loadingLabel={t("settings.agentAccounts.saving")} disabled={!hasUnsavedChanges || saveError?.needsRefresh} onClick={() => void save()} size="sm" variant="primary"><Save />{t("files.saveFile")}</Button></div> : <><Button aria-label={t("files.editFile")} className="ml-auto" disabled={!detail.editable || !detail.fileFingerprint || Boolean(commitSha) || Boolean(view)} onClick={() => { cancelFileAnnotations(annotation, (target) => target.surface !== "review" && target.path === path); setMode("file"); setDraft(detail.content); setDraftBaseline(detail); setIncomingBaseline(undefined); setEditing(true); }} size="icon-sm" variant="ghost"><Pencil /></Button><Button aria-label={t("files.addFeedback")} onClick={() => annotation.begin({ path: detail.path, previousPath: detail.previousPath, side: "file", scope, surface: "focused", workspaceVersion: detail.workspaceVersion, fileFingerprint: detail.fileFingerprint })} size="icon-sm" variant="ghost"><MessageSquarePlus /></Button></>}
		{wholeFileAnnotationTarget ? <div className="absolute right-2 top-full z-50 w-[min(32rem,calc(100%-1rem))]"><FileAnnotationComposer annotation={annotation} target={wholeFileAnnotationTarget} /></div> : null}
	</div>;
	return <div className="relative min-w-0">{tabs}<EditProvider createEditor={createEditor}>{effectiveMode === "diff" ? <CloudDiffFile annotation={annotation} annotationRange={annotationRange} baseUrl={baseUrl} chatReferences={chatReferences} client={client} commitSha={fileCommitSha} file={detail} onActiveSelectionChange={() => undefined} orgId={orgId} patch={detail.diff} revealLine={initialLine ? { line: initialLine, requestKey: initialRequestKey } : undefined} scope={scope} sessionId={sessionId} source={source} split={split && (detail.status === "modified" || detail.status === "renamed")} surface="focused" view={view} workspaceVersion={detail.workspaceVersion} fallback={<PanelMessage>{t("files.diffUnavailable")}</PanelMessage>} /> : effectiveMode === "rendered" ? <MarkdownFileView content={detail.content} filePath={path} sessionId={sessionId} truncated={detail.contentTruncated} version={query.dataUpdatedAt} /> : <CompleteCloudFileView annotation={annotation} annotationRange={annotationRange} baseUrl={baseUrl} chatReferences={chatReferences} client={client} commitSha={fileCommitSha} detail={editing ? { ...detail, content: draft } : detail} editing={editing} onEditChange={setDraft} onNeedsData={active ? onNeedsData : undefined} orgId={orgId} ready={ready} revealLine={initialLine ? { line: initialLine, requestKey: initialRequestKey } : undefined} scope={scope} sessionId={sessionId} source={source} view={view} />}</EditProvider>{saveError ? <div className="flex flex-col gap-1.5 border-t border-error/40 bg-error/10 px-3 py-2 text-xs text-error" role="alert"><div className="flex items-center gap-2"><p className="min-w-0 flex-1">{incomingBaseline ? t("files.overwriteChanged") : saveError.summary}</p>{incomingBaseline ? <Button onClick={() => { setDraftBaseline(incomingBaseline); setIncomingBaseline(undefined); setSaveError(null); }} size="sm" variant="destructive-ghost">{t("files.allowOverwrite")}</Button> : saveError.needsRefresh ? <Button disabled={query.isFetching} onClick={async () => { const refreshed = await query.refetch(); if (!refreshed.error && refreshed.data) setIncomingBaseline(refreshed.data); }} size="sm" variant="ghost">{t("files.reload")}</Button> : saveError.retryable ? <RetryButton disabled={saving} onClick={() => void save()} /> : null}</div><CloudErrorDetails detail={saveError.detail} /></div> : null}<FileAnnotationSendBar annotation={annotation} className="sticky bottom-0 z-20" surface="focused" /></div>;
}

function CompleteCloudFileView({ annotation, annotationRange, baseUrl, chatReferences, client, commitSha, detail, editing, onEditChange, onNeedsData, orgId, ready, revealLine, scope, sessionId, source, view }: { annotation: FileAnnotationModel; annotationRange?: FileAnnotationRange; baseUrl: string; chatReferences: boolean; client: CloudCpClient; commitSha?: string; detail: CloudCpWorkspaceReviewFileResponse; editing: boolean; onEditChange: (content: string) => void; onNeedsData?: () => void; orgId: string; ready: boolean; revealLine?: { line: number; requestKey: number }; scope: CloudCpWorkspaceReviewScope; sessionId: string; source?: FilesSource; view?: CloudCpWorkspaceReviewView }) {
	const { t } = useTranslation();
	const needsRevision = detail.deleted || detail.contentTruncated;
	const side = detail.deleted ? "before" : "after";
	const revision = useQuery({ ...cloudWorkspaceReviewRevisionQueryOptions({ client, baseUrl, orgId, sessionId, query: view ? { ...view, path: detail.path, scope, side } : { path: detail.path, scope, commitSha, side, workspaceVersion: detail.workspaceVersion } }), enabled: needsRevision && ready });
	const waitingForRevision = needsRevision && !ready && revision.data === undefined;
	useEffect(() => {
		if (waitingForRevision) onNeedsData?.();
	}, [onNeedsData, waitingForRevision]);
	if (needsRevision && revision.isPending) return <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (revision.error) return <PanelMessage>{revision.error.message}</PanelMessage>;
	const resolved = revision.data ? { ...detail, deleted: false, binary: revision.data.binary, content: revision.data.content, contentTruncated: revision.data.truncated, size: revision.data.size } : detail;
	const local = localDetail(resolved);
	if (editing && !local.deleted && !local.binary && !local.contentTruncated && /\.(md|markdown)$/i.test(local.path)) {
		return <MarkdownEditor filePath={local.path} onChange={onEditChange} value={local.content} />;
	}
	// The commit (or the PR's) this content is from travels with any code added to the chat.
	return <ReadOnlyFileView annotation={annotation} annotationRange={annotationRange} chatReferences={chatReferences} commitSha={commitSha} detail={local} editing={editing} onEditChange={onEditChange} revealLine={revealLine} scope={scope === "untracked" ? "combined" : scope} sessionId={sessionId} side={side} source={source} />;
}
