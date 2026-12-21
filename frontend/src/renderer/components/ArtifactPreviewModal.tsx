import { ArrowUpRight, ExternalLink, MessageSquarePlus } from "@/components/app-icons";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import { useArtifactFileChanges } from "../hooks/useArtifactFileChanges";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { useCloudArtifactAccess, usePinnedArtifactUrl } from "../hooks/useCloudArtifacts";
import { useCloudCp } from "../hooks/useCloudCp";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { useArtifactFrameEscape } from "../lib/artifact-escape";
import { artifactKey, canChangeSessionArtifacts, type ArtifactRow } from "../lib/artifacts";
import type { ArtifactMenuAction } from "../lib/artifact-menu";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { artifactRenameContext, listArtifactPaths, type ListedArtifact } from "../lib/artifact-note-paths";

/** A file its session lists, by identity, path and name. */
type SessionFile = ListedArtifact & { name: string };
import { closeOneNoteLayer } from "./artifact-comments/ArtifactNoteBox";
import { ArtifactOverlayContext, overlayInside } from "./artifact-comments/artifact-overlay";
import { escapeHeldByThreadDraft, LocalArtifactCommentsButton } from "./artifact-comments/LocalArtifactComments";
import { artifactCommentsKind, localCommentsPickable } from "./artifact-comments/ArtifactComments";
import { ArtifactPageFeedback } from "./ArtifactPageFeedback";
import { LOCAL_HOST } from "../lib/hosts";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { useStartSessionFromArtifact } from "../hooks/useStartSessionFromArtifact";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import { ArtifactActionsMenu } from "./ArtifactActionsMenu";
import { ShareArtifactButton, useArtifactShareFile } from "./ShareArtifactPopover";
import { ArtifactFileView } from "./ArtifactFileView";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { CloudArtifactFrame } from "./CloudArtifactFrame";
import { SharedArtifactFrame, type SharedViewAccount } from "./SharedArtifactFrame";
import type { CloudCpArtifactShareView } from "../lib/cloud-cp";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, settingsDialogContentClass } from "./ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

import { ArtifactFindScope } from "./ArtifactFindScope";

export function ArtifactPreviewModal({ artifact, projectName, onClose, onSharedFailed, onSharedViewed, sessionArtifacts, sharedUnavailableAction }: {
	artifact: ArtifactRow | null;
	/** The files its session lists, the previewed one among them: which notes kept by path are its own. */
	sessionArtifacts?: readonly SessionFile[];
	projectName: string;
	onClose: () => void;
	/** Someone else's link opened for this account (see SharedArtifactFrame's onViewed). */
	onSharedViewed?: (view: CloudCpArtifactShareView, account: SharedViewAccount) => void;
	/** Someone else's link did not open. */
	onSharedFailed?: (reason: "not_found" | "error") => void;
	/** Shown when someone else's link is no longer shared. */
	sharedUnavailableAction?: ReactNode;
}) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	const requestWorkspaceFileOpen = useUiStore((state) => state.requestWorkspaceFileOpen);
	const restoreFocusOnClose = useRestoreFocusOnClose(Boolean(artifact));
	const titleRef = useRef<HTMLHeadingElement>(null);
	// Escape pressed in the previewed page never reaches the dialog's own handler.
	useArtifactFrameEscape(Boolean(artifact), () => titleRef.current?.closest("[role='dialog']") ?? null, onClose);
	const id = artifact ? artifactKey(artifact) : "";
	const pinned = useArtifactsViewStore((state) => state.pinnedArtifactIds.includes(id));
	const togglePinnedArtifact = useArtifactsViewStore((state) => state.togglePinnedArtifact);
	const share = useArtifactShareFile(artifact);
	const startSession = useStartSessionFromArtifact();
	const cloudUserId = useCloudMeUserId(Boolean(artifact?.cloud));
	// An unpublished file of your own takes comments even once its session is archived or gone.
	const own = Boolean(artifact && !artifact.shared && canChangeSessionArtifacts(artifact.cloud, cloudUserId));
	// Anyone who sees a live session may message it, as in its own viewer.
	const live = Boolean(artifact && !artifact.shared && !artifact.kept && !artifact.archived);
	const takesNotes = Boolean((own || live) && artifact && !commentsOnPage(artifact) && notesPlaceable(artifact));
	const notesKey = artifact ? artifactCommentsKey(artifact.sessionId, artifact.path, artifact.cloud ? undefined : artifact.hostId, artifact.id) : "";
	// Comment boxes and popovers go inside the dialog, which takes no clicks or focus outside it.
	const [layer, setLayer] = useState<HTMLDivElement | null>(null);
	const overlay = useMemo(() => (layer?.parentElement ? overlayInside(layer, layer.parentElement) : null), [layer]);
	const openInSession = () => {
		if (!artifact) return;
		onClose();
		// A kept file has no session to open; a new one can start from it.
		if (artifact.kept) {
			void startSession(artifact);
			return;
		}
		requestWorkspaceFileOpen(artifact.sessionId, artifact.path, artifact.hostId, "artifact");
		navigateToSession(artifact.projectId, artifact.sessionId, artifact.hostId ?? LOCAL_HOST);
	};
	return (
		<Dialog open={Boolean(artifact)} onOpenChange={(open) => { if (!open) onClose(); }}>
			{artifact ? (
				<DialogContent
					className={cn(settingsDialogContentClass, "h-[min(52rem,calc(100svh_-_var(--size-toolbar)_-_var(--size-toolbar)_-_var(--space-8)))] max-h-none w-[min(72rem,calc(100vw-var(--space-8)))]")}
					onCloseAutoFocus={restoreFocusOnClose}
					// Escape closes an open note box, then comment mode, then the preview, wherever focus is in it.
					onEscapeKeyDown={(event) => {
						const target = event.target instanceof Element ? event.target : null;
						// A note box closes itself on an Escape inside it; a pin is the notes' layer, not a box.
						if (target?.closest("[data-artifact-note-box]") || escapeHeldByThreadDraft(target)) event.preventDefault();
						else if (closeOneNoteLayer(target?.closest("[role='dialog']") ?? null, notesKey || undefined)) event.preventDefault();
					}}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						titleRef.current?.focus();
					}}
					showCloseButton={false}
				>
					<header className="flex shrink-0 items-center gap-2 py-1 pl-4 pr-2">
						<div className="flex min-w-0 flex-1 items-baseline gap-2">
							<DialogTitle className="min-w-0 truncate text-control outline-none" ref={titleRef} tabIndex={-1}>{artifact.name}</DialogTitle>
							<DialogDescription className="min-w-0 shrink-[2] truncate text-caption">{artifact.shared ? projectName : `${projectName} · ${artifact.sessionTitle}`}</DialogDescription>
						</div>
						{artifact.shared ? (
							// Someone else's link: view only, with its viewer page a click away.
							<div className="relative z-10 flex shrink-0 items-center gap-0.5">
								{artifact.shared.viewerUrl ? (
									<Tooltip>
										<TooltipTrigger asChild>
											<Button asChild aria-label={t("artifacts.openInBrowser")} className="shrink-0" size="icon-sm" variant="quiet">
												<a href={artifact.shared.viewerUrl} rel="noreferrer" target="_blank">
													<ExternalLink aria-hidden="true" className="size-icon-sm" />
												</a>
											</Button>
										</TooltipTrigger>
										<TooltipContent side="bottom">{t("artifacts.openInBrowser")}</TooltipContent>
									</Tooltip>
								) : null}
								<DialogClose asChild>
									<CloseButton aria-label={t("common.close")} className="shrink-0" size="icon-sm" />
								</DialogClose>
							</div>
						) : <div className="relative z-10 flex shrink-0 items-center gap-0.5">
							{takesNotes && localCommentsPickable(artifact.path) ? <LocalArtifactCommentsButton queueKey={notesKey} /> : null}
							{share ? <ShareArtifactButton className="transition-none" file={share} iconOnly name={artifact.name} published={Boolean(artifact.shareUrl)} revision={artifact.updatedAt} /> : null}
							<ArtifactActionsMenu
								artifact={artifact}
								hostId={artifact.hostId}
								notesPathShared={artifactRenameContext(artifact, listArtifactPaths(sessionArtifacts ?? [artifact])).pathShared}
								session={{ id: artifact.sessionId, cloud: artifact.cloud }}
								iconOnly
								verticalDots
								share={share}
								pinInMenu
								pinned={pinned}
								onTogglePin={() => togglePinnedArtifact(id)}
								onDeleted={onClose}
								errorClassName="bottom-auto top-full mb-0 mt-2"
								className="transition-none"
							/>
							<Tooltip>
								<TooltipTrigger asChild>
									<Button aria-label={t(artifact.kept ? "artifacts.startSession" : "artifacts.openInSession")} className="shrink-0" onClick={openInSession} size="icon-sm" type="button" variant="quiet">
										{artifact.kept ? <MessageSquarePlus aria-hidden="true" className="size-icon-sm" /> : <ArrowUpRight aria-hidden="true" className="size-icon-sm" />}
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom">{t(artifact.kept ? "artifacts.startSession" : "artifacts.openInSession")}</TooltipContent>
							</Tooltip>
							<DialogClose asChild>
								<CloseButton aria-label={t("common.close")} className="shrink-0" size="icon-sm" />
							</DialogClose>
						</div>}
					</header>
					<div className="relative min-h-0 flex-1 overflow-hidden">
						<ArtifactOverlayContext.Provider value={overlay}>
						<ArtifactFindScope identity={artifactKey(artifact)} enabled={!artifact.cloud && !artifact.hostId && !artifact.shared}>
							{artifact.shared
								? <SharedArtifactFrame key={artifactKey(artifact)} linkId={artifact.shared.linkId} onFailed={onSharedFailed} onViewed={onSharedViewed} title={artifact.name} unavailableAction={sharedUnavailableAction} />
								: <ArtifactPreviewBody artifact={artifact} key={artifactKey(artifact)} live={live} onSent={openInSession} sessionArtifacts={sessionArtifacts} takesNotes={takesNotes} />}
						</ArtifactFindScope>
						</ArtifactOverlayContext.Provider>
					</div>
					<div className="contents" ref={setLayer} />
				</DialogContent>
			) : null}
		</Dialog>
	);
}

/** Whether the preview can show notes on the file where they are: not on a page framed from the cloud or another host. */
function notesPlaceable(artifact: ArtifactRow): boolean {
	if (artifact.kind !== "html") return true;
	return !artifact.cloud && !(artifact.hostId && artifact.hostId !== LOCAL_HOST) && Boolean(artifact.inlineUrl && isInlineArtifactUrl(artifact.inlineUrl));
}

/** Published with comments of its own; a PDF's or diagram's page takes none, so its threads stay here. */
function commentsOnPage(artifact: ArtifactRow): boolean {
	return Boolean(artifact.shareUrl) && artifactCommentsKind(artifact.path) !== null;
}

/** `live`: its session takes this person's messages; `takesNotes`: a file whose comments are kept here. */
function ArtifactPreviewBody({ artifact, live, onSent, sessionArtifacts, takesNotes }: { artifact: ArtifactRow; live: boolean; onSent: () => void; sessionArtifacts?: readonly SessionFile[]; takesNotes: boolean }) {
	const { t } = useTranslation();
	// A send that ends after this preview closed, or moved to another file, opens nothing.
	const open = useRef(false);
	useEffect(() => {
		open.current = true;
		return () => {
			open.current = false;
		};
	}, []);
	const openSent = () => {
		if (open.current) onSent();
	};
	const cloud = Boolean(artifact.cloud);
	const access = useCloudArtifactAccess({ id: artifact.sessionId, cloud: artifact.cloud }, cloud);
	const pinned = usePinnedArtifactUrl(cloud ? access.data : undefined, cloud ? artifact.path : undefined, artifact.updatedAt);
	const { client: cloudClient } = useCloudCp(cloud);
	const page = artifact.kind === "html" && artifact.inlineUrl && isInlineArtifactUrl(artifact.inlineUrl) ? artifact.inlineUrl : undefined;
	const contentUrl = artifactContentUrl(artifact.sessionId, artifact.path, artifact.rawUrl);
	// Comments follow the file by its identity, as in its session's viewer.
	const renamed = useMemo(() => artifactRenameContext(artifact, listArtifactPaths(sessionArtifacts ?? [artifact])), [artifact, sessionArtifacts]);
	const notesHost = artifact.cloud ? undefined : artifact.hostId;
	useEffect(() => {
		if (sessionArtifacts) useArtifactCommentsStore.getState().follow(artifact.sessionId, notesHost, sessionArtifacts);
	}, [artifact.sessionId, notesHost, sessionArtifacts]);
	const previousPaths = renamed.previousPaths.join("\u0000");
	const identity = useMemo(() => ({
		id: artifact.id,
		version: artifact.updatedAt,
		previousPaths: previousPaths ? previousPaths.split("\u0000") : [],
		...(renamed.pathShared ? { pathShared: true } : {}),
	}), [artifact.id, artifact.updatedAt, previousPaths, renamed.pathShared]);
	// The preview has no file menu: Add feedback is not offered here.
	const menuActions = useRef<ArtifactMenuAction[]>([]);
	// A file the agent rewrites while it is open shows the new content. The
	// change stream is this computer's daemon's, so a remote host's file is
	// not followed.
	useArtifactFileChanges({ id: artifact.sessionId, cloud: artifact.cloud }, !artifact.hostId);
	if (artifact.cloud) {
		const orgId = artifact.cloud.orgId;
		if (access.isError) return <PanelMessage action={<RetryButton onClick={() => { void access.refetch(); }} />}>{t("artifacts.accessError")}</PanelMessage>;
		if (!pinned.url) return <PanelMessage>{t("files.loading")}</PanelMessage>;
		const accessRefused = () => {
			pinned.repin();
			void access.refetch();
		};
		if (artifact.kind === "html") return <CloudArtifactFrame cacheGroup={`cloud:${artifact.sessionId}:${artifact.path}`} cacheKey={`cloud:${artifact.sessionId}:${artifact.path}:${artifact.updatedAt}`} onAccessRefused={accessRefused} owner={{ sessionId: artifact.sessionId, path: artifact.path, cloud: true }} title={artifact.name} url={pinned.url} />;
		return <ArtifactFileView artifact={identity} artifactName={artifact.name} artifactRoot={pinned.root} canSend={live} cloud noFeedback={!takesNotes && !live} onAccessRefused={accessRefused} onSent={openSent} path={artifact.path} published={commentsOnPage(artifact)} rawUrl={pinned.url} readOnly sendMessage={async (message) => { await cloudClient.sendSessionMessage(orgId, artifact.sessionId, { text: message }); }} sessionId={artifact.sessionId} />;
	}
	// Another host's page has no inline origin here: it is framed, sandboxed, from its proxy's artifact origin.
	if (artifact.kind === "html" && artifact.hostId && artifact.hostId !== LOCAL_HOST && artifact.rawUrl) {
		return <CloudArtifactFrame cacheGroup={`host:${artifact.hostId}:${artifact.sessionId}:${artifact.path}`} cacheKey={`host:${artifact.hostId}:${artifact.sessionId}:${artifact.path}:${artifact.updatedAt}`} key={`${artifact.rawUrl}:${artifact.updatedAt}`} owner={{ sessionId: artifact.sessionId, path: artifact.path, hostId: artifact.hostId }} source="host" title={artifact.name} url={artifact.rawUrl} />;
	}
	if (page) {
		const frame = <ArtifactPageFrame className="h-full w-full border-0 bg-background" key={`${page}:${artifact.updatedAt}`} owner={{ sessionId: artifact.sessionId, path: artifact.path }} revision={artifact.updatedAt} src={page} title={artifact.name} />;
		if (!takesNotes) return frame;
		// Notes on its elements, picked in comment mode, as in its session's viewer.
		return (
			<ArtifactPageFeedback artifact={identity} canSend={live} hostId={artifact.hostId} menuActions={menuActions} name={artifact.name} onSent={openSent} path={artifact.path} sessionId={artifact.sessionId}>
				{frame}
			</ArtifactPageFeedback>
		);
	}
	if (!contentUrl) return <PanelMessage>{t("artifactLink.noPreview")}</PanelMessage>;
	return <ArtifactFileView artifact={identity} artifactName={artifact.name} canSend={live} hostId={artifact.hostId} onSent={openSent} path={artifact.path} published={commentsOnPage(artifact)} rawUrl={artifact.rawUrl} noFeedback={!takesNotes && !live} readOnly sessionId={artifact.sessionId} />;
}
