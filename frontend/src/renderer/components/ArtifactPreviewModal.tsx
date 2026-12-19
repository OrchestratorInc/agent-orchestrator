import { ArrowUpRight, ExternalLink, MessageSquarePlus } from "@/components/app-icons";
import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import { useArtifactFileChanges } from "../hooks/useArtifactFileChanges";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { useCloudArtifactAccess, usePinnedArtifactUrl } from "../hooks/useCloudArtifacts";
import { useCloudCp } from "../hooks/useCloudCp";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { useArtifactFrameEscape } from "../lib/artifact-escape";
import { artifactKey, type ArtifactRow } from "../lib/artifacts";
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

export function ArtifactPreviewModal({ artifact, projectName, onClose, onSharedFailed, onSharedViewed, sharedUnavailableAction }: {
	artifact: ArtifactRow | null;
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
							{share ? <ShareArtifactButton className="transition-none" file={share} iconOnly name={artifact.name} published={Boolean(artifact.shareUrl)} revision={artifact.updatedAt} /> : null}
							<ArtifactActionsMenu
								artifact={artifact}
								hostId={artifact.hostId}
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
					<div className="min-h-0 flex-1 overflow-hidden">
						<ArtifactFindScope identity={artifactKey(artifact)} enabled={!artifact.cloud && !artifact.hostId && !artifact.shared}>
							{artifact.shared
								? <SharedArtifactFrame key={artifactKey(artifact)} linkId={artifact.shared.linkId} onFailed={onSharedFailed} onViewed={onSharedViewed} title={artifact.name} unavailableAction={sharedUnavailableAction} />
								: <ArtifactPreviewBody artifact={artifact} key={artifactKey(artifact)} />}
						</ArtifactFindScope>
					</div>
				</DialogContent>
			) : null}
		</Dialog>
	);
}

function ArtifactPreviewBody({ artifact }: { artifact: ArtifactRow }) {
	const { t } = useTranslation();
	const cloud = Boolean(artifact.cloud);
	const access = useCloudArtifactAccess({ id: artifact.sessionId, cloud: artifact.cloud }, cloud);
	const pinned = usePinnedArtifactUrl(cloud ? access.data : undefined, cloud ? artifact.path : undefined, artifact.updatedAt);
	const { client: cloudClient } = useCloudCp(cloud);
	const page = artifact.kind === "html" && artifact.inlineUrl && isInlineArtifactUrl(artifact.inlineUrl) ? artifact.inlineUrl : undefined;
	const contentUrl = artifactContentUrl(artifact.sessionId, artifact.path, artifact.rawUrl);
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
		return <ArtifactFileView artifactName={artifact.name} artifactRoot={pinned.root} cloud noFeedback={artifact.archived} onAccessRefused={accessRefused} path={artifact.path} rawUrl={pinned.url} readOnly sendMessage={async (message) => { await cloudClient.sendSessionMessage(orgId, artifact.sessionId, { text: message }); }} sessionId={artifact.sessionId} />;
	}
	// Another host's page has no inline origin here: it is framed, sandboxed, from its proxy's artifact origin.
	if (artifact.kind === "html" && artifact.hostId && artifact.hostId !== LOCAL_HOST && artifact.rawUrl) {
		return <CloudArtifactFrame cacheGroup={`host:${artifact.hostId}:${artifact.sessionId}:${artifact.path}`} cacheKey={`host:${artifact.hostId}:${artifact.sessionId}:${artifact.path}:${artifact.updatedAt}`} key={`${artifact.rawUrl}:${artifact.updatedAt}`} owner={{ sessionId: artifact.sessionId, path: artifact.path, hostId: artifact.hostId }} source="host" title={artifact.name} url={artifact.rawUrl} />;
	}
	if (page) {
		return <ArtifactPageFrame className="h-full w-full border-0 bg-background" key={`${page}:${artifact.updatedAt}`} owner={{ sessionId: artifact.sessionId, path: artifact.path }} revision={artifact.updatedAt} src={page} title={artifact.name} />;
	}
	if (!contentUrl) return <PanelMessage>{t("artifactLink.noPreview")}</PanelMessage>;
	return <ArtifactFileView artifactName={artifact.name} hostId={artifact.hostId} path={artifact.path} rawUrl={artifact.rawUrl} noFeedback={artifact.archived} readOnly sessionId={artifact.sessionId} />;
}
