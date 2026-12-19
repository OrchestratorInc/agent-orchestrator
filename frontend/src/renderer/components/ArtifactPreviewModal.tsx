import { ArrowUpRight, ExternalLink, MessageSquarePlus } from "@/components/app-icons";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import { useArtifactFileChanges } from "../hooks/useArtifactFileChanges";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { useCloudArtifactAccess, usePinnedArtifactUrl } from "../hooks/useCloudArtifacts";
import { useCloudCp } from "../hooks/useCloudCp";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { useArtifactFrameEscape } from "../lib/artifact-escape";
import { artifactKey, type ArtifactRow } from "../lib/artifacts";
import { fileMediaKind, mediaCrossOrigin } from "../lib/file-media";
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
import { MediaViewer, type MediaViewerItem } from "./MediaViewer";
import { SharedArtifactFrame, type SharedViewAccount } from "./SharedArtifactFrame";
import { saveArtifactMedia } from "./chat/chat-image-actions";
import type { CloudCpArtifactShareView } from "../lib/cloud-cp";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, settingsDialogContentClass } from "./ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

import { ArtifactFindScope } from "./ArtifactFindScope";

export interface ArtifactMediaEntry {
	row: ArtifactRow;
	projectName: string;
}

function artifactMediaUrl(row: ArtifactRow): string | undefined {
	const raw = artifactContentUrl(row.sessionId, row.path, row.rawUrl);
	if (!raw) return undefined;
	return `${raw}${raw.includes("?") ? "&" : "?"}v=${encodeURIComponent(row.updatedAt)}`;
}

function isMediaArtifact(artifact: ArtifactRow | null): "image" | "video" | null {
	if (!artifact || artifact.shared) return null;
	const kind = fileMediaKind(artifact.path);
	return kind === "image" || kind === "video" ? kind : null;
}

export function ArtifactPreviewModal({ artifact, projectName, onClose, onSharedFailed, onSharedViewed, sharedUnavailableAction, mediaArtifacts, onSelectArtifact }: {
	artifact: ArtifactRow | null;
	projectName: string;
	onClose: () => void;
	/** Someone else's link opened for this account (see SharedArtifactFrame's onViewed). */
	onSharedViewed?: (view: CloudCpArtifactShareView, account: SharedViewAccount) => void;
	/** Someone else's link did not open. */
	onSharedFailed?: (reason: "not_found" | "error") => void;
	/** Shown when someone else's link is no longer shared. */
	sharedUnavailableAction?: ReactNode;
	/** Sibling image/video artifacts for minimap navigation in the media viewer. */
	mediaArtifacts?: readonly ArtifactMediaEntry[];
	onSelectArtifact?: (artifact: ArtifactRow, projectName: string) => void;
}) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	const requestWorkspaceFileOpen = useUiStore((state) => state.requestWorkspaceFileOpen);
	const mediaKind = isMediaArtifact(artifact);
	const framedOpen = Boolean(artifact) && !mediaKind;
	const restoreFocusOnClose = useRestoreFocusOnClose(framedOpen);
	const titleRef = useRef<HTMLHeadingElement>(null);
	// Escape pressed in the previewed page never reaches the dialog's own handler.
	useArtifactFrameEscape(framedOpen, () => titleRef.current?.closest("[role='dialog']") ?? null, onClose);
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

	const mediaExtraActions = artifact && mediaKind ? (
		<>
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
					<Button aria-label={t(artifact.kept ? "artifacts.startSession" : "artifacts.openInSession")} onClick={openInSession} size="icon-sm" type="button" variant="media">
						{artifact.kept ? <MessageSquarePlus aria-hidden="true" className="size-icon-sm" /> : <ArrowUpRight aria-hidden="true" className="size-icon-sm" />}
					</Button>
				</TooltipTrigger>
				<TooltipContent>{t(artifact.kept ? "artifacts.startSession" : "artifacts.openInSession")}</TooltipContent>
			</Tooltip>
		</>
	) : null;

	useArtifactFileChanges({ id: artifact?.sessionId ?? "", cloud: artifact?.cloud }, Boolean(mediaKind) && !artifact?.hostId);
	if (artifact && mediaKind) {
		if (artifact.cloud) {
			return (
				<CloudArtifactMediaViewer
					key={artifactKey(artifact)}
					artifact={artifact}
					extraActions={mediaExtraActions}
					kind={mediaKind}
					onClose={onClose}
					projectName={projectName}
				/>
			);
		}
		return (
			<LocalArtifactMediaViewer
				artifact={artifact}
				extraActions={mediaExtraActions}
				mediaArtifacts={mediaArtifacts}
				onClose={onClose}
				onSelectArtifact={onSelectArtifact}
				projectName={projectName}
			/>
		);
	}

	return (
		<Dialog open={framedOpen} onOpenChange={(open) => { if (!open) onClose(); }}>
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

function LocalArtifactMediaViewer({
	artifact,
	projectName,
	mediaArtifacts,
	onSelectArtifact,
	onClose,
	extraActions,
}: {
	artifact: ArtifactRow;
	projectName: string;
	mediaArtifacts?: readonly ArtifactMediaEntry[];
	onSelectArtifact?: (artifact: ArtifactRow, projectName: string) => void;
	onClose: () => void;
	extraActions: ReactNode;
}) {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [retryAttempt, setRetryAttempt] = useState(0);
	const currentKey = artifactKey(artifact);
	const entries = useMemo<readonly ArtifactMediaEntry[]>(() => {
		if (mediaArtifacts && mediaArtifacts.some((entry) => artifactKey(entry.row) === currentKey)) {
			return mediaArtifacts;
		}
		return [{ row: artifact, projectName }];
	}, [artifact, currentKey, mediaArtifacts, projectName]);

	const activeIndex = Math.max(0, entries.findIndex((entry) => artifactKey(entry.row) === currentKey));
	const items = useMemo<MediaViewerItem[]>(() => entries.map((entry) => {
		const entryKey = artifactKey(entry.row);
		const kind = fileMediaKind(entry.row.path) === "video" ? "video" : "image";
		const src = artifactMediaUrl(entry.row);
		const cors = src ? mediaCrossOrigin(src) !== undefined : false;
		return {
			kind,
			key: `${entryKey}:${entry.row.updatedAt}:${retryAttempt}`,
			src,
			name: entry.row.name,
			details: `${entry.projectName} · ${entry.row.sessionTitle}`,
			autoPlay: false,
			onSave: src ? () => {
				void saveArtifactMedia(src, entry.row.name, cors, kind).catch((error: unknown) =>
					showGlobalToast(t("chat.image.saveFailed"), error instanceof Error ? error.message : undefined, "error"),
				);
			} : undefined,
			errorFallback: (
				<>
					<p className="m-0 text-center text-xs text-muted-foreground">{t("files.error.loadFile")}</p>
					<RetryButton onClick={() => setRetryAttempt((count) => count + 1)} />
				</>
			),
			extraActions: entryKey === currentKey ? extraActions : undefined,
		};
	}), [currentKey, entries, extraActions, retryAttempt, showGlobalToast, t]);

	return (
		<MediaViewer
			items={items}
			index={activeIndex}
			onIndexChange={(next) => {
				if (next === null) {
					onClose();
					return;
				}
				const target = entries[next];
				if (target) onSelectArtifact?.(target.row, target.projectName);
			}}
		/>
	);
}

function CloudArtifactMediaViewer({
	artifact,
	projectName,
	kind,
	onClose,
	extraActions,
}: {
	artifact: ArtifactRow;
	projectName: string;
	kind: "image" | "video";
	onClose: () => void;
	extraActions: ReactNode;
}) {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const access = useCloudArtifactAccess({ id: artifact.sessionId, cloud: artifact.cloud }, true);
	const pinned = usePinnedArtifactUrl(access.data, artifact.path, artifact.updatedAt);

	const items = useMemo<MediaViewerItem[]>(() => [{
		kind,
		key: `${artifactKey(artifact)}:${artifact.updatedAt}`,
		src: access.isError ? undefined : pinned.url,
		name: artifact.name,
		details: `${projectName} · ${artifact.sessionTitle}`,
		crossOrigin: undefined,
		autoPlay: false,
		onSave: pinned.url ? () => {
			void saveArtifactMedia(pinned.url!, artifact.name, false, kind).catch((error: unknown) =>
				showGlobalToast(t("chat.image.saveFailed"), error instanceof Error ? error.message : undefined, "error"),
			);
		} : undefined,
		extraActions,
		onError: () => {
			pinned.repin();
			void access.refetch();
		},
		loadingFallback: access.isError ? (
			<>
				<p className="m-0 text-center text-xs text-muted-foreground">{t("artifacts.accessError")}</p>
				<RetryButton onClick={() => { void access.refetch(); }} />
			</>
		) : (
			<p className="m-0 text-xs text-muted-foreground">{t("files.loading")}</p>
		),
	}], [access, artifact, extraActions, kind, pinned, projectName, showGlobalToast, t]);

	return (
		<MediaViewer
			items={items}
			index={0}
			onIndexChange={(next) => { if (next === null) onClose(); }}
		/>
	);
}
