import type { CloudErrorCopy } from "../lib/cloud-error-copy";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FileAnnotationRange } from "../../shared/chat-file-reference";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudWorkspaceReady } from "../hooks/useCloudWorkspaceReady";
import { cloudWorkspaceView } from "../hooks/useCloudWorkspaceReview";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import type { FilesSource } from "../hooks/useSessionWorkspaceFiles";
import { cloudLifecycleStage, resumeCloudSession } from "../lib/cloud-lifecycle";
import { snapshotAnnotationSource } from "../lib/files-review-selection";
import { splitWorkspaceRepositoryPath, withWorkspaceRepository, type CloudCpWorkspaceReviewScope } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { RetryButton, type FileAnnotationModel } from "./WorkspaceDiffView";
import { CloudFileContentPane as CloudFileContent } from "./cloud-workspace/CloudFileContentPane";
import type { CloudFileViewMode } from "./cloud-workspace/CloudFileContentPane";
import { CloudWorkspaceExplorer, type CloudFileOpenOptions } from "./cloud-workspace/CloudWorkspaceExplorer";
import { repositoryAnnotationModel } from "./cloud-workspace/repositoryAnnotation";

export function CloudWorkspaceDiff({ annotation, session, isMaximized = false, onOpenFile, onSplitChange, onToggleMaximized, split, visible }: {
	annotation?: FileAnnotationModel;
	session: WorkspaceSession;
	isMaximized?: boolean;
	onOpenFile?: (path: string, options?: CloudFileOpenOptions) => void;
	onSplitChange?: (split: boolean) => void;
	onToggleMaximized?: (next: boolean) => void;
	split?: boolean;
	visible?: boolean;
}) {
	return <CloudWorkspaceExplorer annotation={annotation} isMaximized={isMaximized} onOpenFile={onOpenFile} onSplitChange={onSplitChange} onToggleMaximized={onToggleMaximized} session={session} split={split} visible={visible} />;
}

export function CloudFileContentPane({ active, annotation, annotationRange, commitSha, fileKey, initialEditing, initialLine, initialMode, initialRequestKey, onDirtyChange, onSaveReady, path, scope, session, source, split = false }: {
	/** False while the view is kept mounted behind another tab. */
	active?: boolean;
	annotation: FileAnnotationModel;
	/** A chat reference's lines to reveal and highlight. */
	annotationRange?: FileAnnotationRange;
	commitSha?: string;
	/** Tab identity, distinct from the path for a read-only snapshot. */
	fileKey?: string;
	initialEditing?: boolean;
	initialLine?: number;
	initialMode?: CloudFileViewMode;
	initialRequestKey?: number;
	onDirtyChange?: (path: string, dirty: boolean) => void;
	onSaveReady?: (path: string, save: (() => Promise<true | CloudErrorCopy>) | null) => void;
	path: string;
	scope?: CloudCpWorkspaceReviewScope;
	session: WorkspaceSession;
	/** A branch's or PR's commits (a snapshot) instead of the worktree. */
	source?: FilesSource;
	split?: boolean;
}) {
	const { baseUrl, client } = useCloudCp();
	const orgId = session.cloud?.orgId ?? "";
	const snapshot = source?.kind === "snapshot" ? source : undefined;
	const view = useMemo(() => (snapshot ? cloudWorkspaceView(snapshot.view, snapshot.commitShas ?? []) : undefined), [snapshot]);
	// Comments on a branch's or PR's file tell the agent which revision they are about.
	const sendSnapshotAnnotation = useCallback(async (message: string) => { await client.sendSessionMessage(orgId, session.id, { text: message }); }, [client, orgId, session.id]);
	const snapshotAnnotation = useFileAnnotation(session.id, { source: snapshot ? snapshotAnnotationSource(snapshot) : "Workspace", sendMessage: sendSnapshotAnnotation });
	const paneAnnotation = snapshot ? snapshotAnnotation : annotation;
	// A waking or starting session's file waits until its workspace answers;
	// what was read before stays on screen meanwhile.
	const ready = useCloudWorkspaceReady(session);
	// A paused session wakes for a shown file it has not read, once per pause.
	const paused = cloudLifecycleStage(session) === "paused";
	const wokeRef = useRef("");
	const wakeAttemptRef = useRef(0);
	const [wakeFailure, setWakeFailure] = useState<{ sessionId: string; message: string }>();
	useLayoutEffect(() => {
		if (paused) return;
		if (wokeRef.current) {
			wokeRef.current = "";
			wakeAttemptRef.current += 1;
		}
		setWakeFailure(undefined);
	}, [paused]);
	const wakeError = paused && wakeFailure?.sessionId === session.id ? wakeFailure.message : undefined;
	const wakeForFile = useCallback(() => {
		if (!orgId || !paused || wokeRef.current === session.id) return;
		wokeRef.current = session.id;
		setWakeFailure(undefined);
		const attempt = ++wakeAttemptRef.current;
		const wakingId = session.id;
		void resumeCloudSession(client, orgId, wakingId).catch((error: unknown) => {
			if (attempt === wakeAttemptRef.current) setWakeFailure({ sessionId: wakingId, message: error instanceof Error ? error.message : String(error) });
		});
	}, [client, orgId, paused, session.id]);
	const retryWake = () => {
		wokeRef.current = "";
		wakeForFile();
	};
	const tabKey = fileKey ?? path;
	const handleDirtyChange = useCallback((dirty: boolean) => onDirtyChange?.(tabKey, dirty), [onDirtyChange, tabKey]);
	const handleSaveReady = useCallback((save: (() => Promise<true | CloudErrorCopy>) | null) => onSaveReady?.(tabKey, save), [onSaveReady, tabKey]);
	// A sibling repository's file is opened as ../<repository>/<path>; its
	// calls and comments go to that repository.
	const target = splitWorkspaceRepositoryPath(path);
	const scopedClient = withWorkspaceRepository(client, target.repository);
	const scopedAnnotation = useMemo(() => repositoryAnnotationModel(paneAnnotation, target.repository), [paneAnnotation, target.repository]);
	return <section className="relative flex h-full min-h-0 flex-col bg-background">
		{wakeError ? <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 text-xs text-muted-foreground" role="alert">
			<p className="min-w-0 flex-1">{wakeError}</p>
			<RetryButton onClick={retryWake} />
		</div> : null}
		<div className="board-scrollbar min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
			<CloudFileContent active={active} annotation={scopedAnnotation} annotationRange={annotationRange} baseUrl={baseUrl} chatReferences={target.repository === undefined} client={scopedClient} commitSha={commitSha} initialEditing={initialEditing} initialLine={initialLine} initialMode={initialMode} initialRequestKey={initialRequestKey} onDirtyChange={handleDirtyChange} onSaveReady={handleSaveReady} orgId={orgId} path={target.path} ready={ready} scope={scope} sessionId={session.id} source={source} split={split} view={view} onNeedsData={wakeForFile} />
		</div>
	</section>;
}
