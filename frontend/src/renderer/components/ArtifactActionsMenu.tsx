import { issueArtifactType } from "../../shared/github-issue-artifact";
import { GitHubIssueArtifactDialog } from "./GitHubIssueArtifactDialog";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { fetchWithIdleTimeout, MAX_READ_ARTIFACT_BYTES, readLimitedBody } from "../../shared/limited-body";
import { cloudCpFetch } from "../lib/cloud-cp/renderer-client";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, ChevronDown, Copy, Download, Ellipsis, ExternalLink, EyeOff, FolderOpen, Link, MessageSquarePlus, MoreVertical, Pencil, Pin, PinOff, Share, SquareTerminal, Trash2 } from "@/components/app-icons";
import type { OpenArtifactsTargetId } from "../../shared/editor-handoff";
import { isBrowserArtifactPath } from "../../shared/editor-handoff";
import { useOpenArtifactInBrowser, useOpenSessionArtifacts } from "../hooks/useEditorHandoff";
import { deleteSessionArtifactFile, sessionArtifactFileQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { artifactVersionQueryOptions } from "../hooks/useArtifactVersions";
import { cloudSessionsQueryKey, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { keptArtifactsQueryKey } from "../hooks/useKeptArtifacts";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { cloudArtifactFileUrl, useCloudArtifactAccess } from "../hooks/useCloudArtifacts";
import { aoBridge } from "../lib/bridge";
import type { CloudCpClient } from "../lib/cloud-cp";
import { artifactChangeError, artifactKey, canChangeSessionArtifacts, findHostShareLink, savedArtifactKey } from "../lib/artifacts";
import { evictArtifactFramesForArtifact } from "../lib/artifact-frame-cache";
import { fileMediaKind } from "../lib/file-media";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { captureRendererEvent } from "../lib/telemetry";
import { deleteTargets, prepareUnpublish, publishedCheck, warnLinksStillLive } from "../lib/unpublish-artifacts";
import { usePublishedLinkCount } from "../hooks/usePublishedLinkCount";
import { cn } from "../lib/utils";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import type { SessionArtifact, WorkspaceSession } from "../types/workspace";
import { ConfirmDialog } from "./ConfirmDialog";
import { Button } from "./ui/button";
import { ShareArtifactMenuPopover, useHostShareLinks, useShareAccess, useShareAvailable } from "./ShareArtifactPopover";
import { isUnplayableShareVideo, type CloudShareFile } from "../../shared/cloud-share";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";

const ERROR_CLEAR_MS = 5_000;

let latestFileCopy = 0;

export function fileManagerName(): string {
	return isMacPlatform() ? "Finder" : isWindowsPlatform() ? "File Explorer" : "File Manager";
}

export function terminalName(): string {
	return isWindowsPlatform() ? "Command Prompt" : "Terminal";
}

/**
 * Copies a cloud session's artifact files to its folder under ~/.ao and opens
 * it in the file manager, or, given `reveal`, copies only that artifact and
 * shows it there: a cloud session's artifacts live in the control plane, so
 * this is the folder a local session's "Show in" opens. With `browser`, it
 * copies them all, so a page's own files load, and opens `reveal` in the
 * default browser.
 */
export async function openCloudArtifactsFolder(
	client: CloudCpClient,
	baseUrl: string,
	orgId: string,
	sessionId: string,
	reveal?: Pick<SessionArtifact, "path" | "updatedAt">,
	browser = false,
): Promise<void> {
	const [files, access] = await Promise.all([
		reveal && !browser ? [reveal] : client.listSessionArtifacts(orgId, sessionId).then(({ artifacts }) => artifacts),
		client.createSessionArtifactAccess(orgId, sessionId),
	]);
	const root = `${baseUrl.replace(/\/+$/, "")}${access.filesPrefix}`;
	await aoBridge.cloudArtifact.openFolder({
		sessionId,
		files: files.map((file) => ({ path: file.path, url: cloudArtifactFileUrl(root, file.path, file.updatedAt) })),
		reveal: reveal?.path,
		...(browser ? { open: "browser" as const } : {}),
	});
}

/**
 * The open artifact's name, as a menu: show it in the file manager or a
 * terminal (local sessions only), copy its contents or the file itself,
 * download it, or delete it. Another
 * member's cloud session files are view only: the menu then offers none of
 * the actions that change or copy them, and says why.
 */
export function ArtifactActionsMenu({
	artifact,
	downloadUrl,
	hostId,
	notesPathShared,
	session,
	viewingHistoricalVersion = false,
	previewVersion = null,
	iconOnly = false,
	verticalDots = false,
	share,
	variant = "default",
	onEdit,
	pinInMenu = false,
	pinned = false,
	onTogglePin,
	onOpenInSession,
	startsSession = false,
	onDeleted,
	errorClassName,
	className,
	children,
}: {
	artifact: Pick<SessionArtifact, "id" | "name" | "path" | "rawUrl" | "updatedAt" | "shareUrl" | "sha256">;
	downloadUrl?: string;
	hostId?: string;
	session: Pick<WorkspaceSession, "id" | "cloud">;
	/** Another of the session's files was renamed from this one's path: deleting it keeps the notes kept by that path alone. */
	notesPathShared?: boolean;
	viewingHistoricalVersion?: boolean;
	/** The saved version on screen, which Copy contents copies; null is the live file. */
	previewVersion?: number | null;
	iconOnly?: boolean;
	/** Draws the icon-only trigger as a vertical ellipsis. */
	verticalDots?: boolean;
	/**
	 * Adds Publish to an icon-only menu, or Copy public link and Unpublish once
	 * the artifact is published; Publish and Unpublish open the publish panel
	 * under the trigger.
	 */
	share?: Omit<CloudShareFile, "baseUrl" | "shareId">;
	variant?: "default" | "sidebar";
	onEdit?: () => void;
	pinInMenu?: boolean;
	pinned?: boolean;
	onTogglePin?: () => void;
	onOpenInSession?: () => void;
	/** Shows onOpenInSession as Start a session with this, for a file no session lists. */
	startsSession?: boolean;
	onDeleted?: () => void;
	errorClassName?: string;
	className?: string;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const open = useOpenSessionArtifacts();
	const browser = useOpenArtifactInBrowser();
	const [copyError, setCopyError] = useState("");
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const filenameButton = useRef<HTMLButtonElement>(null);
	const [issueOpener, setIssueOpener] = useState<HTMLButtonElement | null>(null);
	const [shareOpen, setShareOpen] = useState(false);
	const [shareIntent, setShareIntent] = useState<"publish" | "unpublish">("publish");
	const published = Boolean(artifact.shareUrl);
	const sharing = useRef(false);
	const shareAvailable = useShareAvailable();
	const canShare = Boolean(share) && iconOnly && shareAvailable && !isUnplayableShareVideo(artifact.path);
	const actionClassName = cn(className, (menuOpen || shareOpen) && "opacity-100 [@media(hover:hover)]:opacity-100");
	// The artifact directory is on this machine only for a local session.
	const local = !hostId && !session.cloud;
	const sidebar = variant === "sidebar";
	const { client: cloudClient, baseUrl: cloudBaseUrl } = useCloudCp(Boolean(session.cloud));
	const owner = canChangeSessionArtifacts(session.cloud, useCloudMeUserId(Boolean(session.cloud)));
	const access = useCloudArtifactAccess(session, Boolean(session.cloud) && !downloadUrl);
	const cloudFileUrl = session.cloud
		? downloadUrl ?? (access.data ? cloudArtifactFileUrl(access.data, artifact.path, artifact.updatedAt) : undefined)
		: undefined;
	const { baseUrl: shareBaseUrl } = useShareAccess();
	// A cloud file's link is looked up while its delete is being confirmed.
	// A remote daemon lists no link: a host's file takes it from this computer's host links.
	const hostLink = findHostShareLink(useHostShareLinks(), hostId ?? "", session.id, artifact);
	const deleted = { ...artifact, ...(hostId && !artifact.shareUrl && hostLink ? { shareUrl: hostLink.url } : {}) };
	const deletesLink = usePublishedLinkCount(shareBaseUrl, publishedCheck({ ...session, hostId }, [deleted]), confirmingDelete) > 0;
	// The deleted file leaves the session's artifact list on the next read.
	// Its link is looked up while the file is there and unpublished once it is
	// gone; a remote host's file is matched to this computer's host links then.
	const remove = useMutation({
		mutationFn: async () => {
			const targets = await deleteTargets(shareBaseUrl, { ...session, hostId }, [deleted]);
			const links = await prepareUnpublish(
				shareBaseUrl,
				share ? targets.map(() => share) : targets,
				{ deleting: [{ hostId, sessionId: session.id, path: artifact.path, id: artifact.id }] },
			);
			await (session.cloud
				? cloudClient.deleteSessionArtifact(session.cloud.orgId, session.id, artifact.path).catch((error: unknown) => { throw artifactChangeError(error, t("artifacts.viewOnly")); })
				: deleteSessionArtifactFile({ path: artifact.path, sessionId: session.id, hostId }));
			// Unsent comments on it have nothing left to point at.
			useArtifactCommentsStore.getState().pruneArtifact(session.id, artifact.path, session.cloud ? undefined : hostId, artifact.id, notesPathShared);
			return links.unpublish();
		},
		onSuccess: async (linksLive) => {
			setConfirmingDelete(false);
			warnLinksStillLive(t, linksLive);
			evictArtifactFramesForArtifact(session.id, artifact.path, hostId);
			const saved = { id: artifact.id, sessionId: session.id, path: artifact.path, hostId };
			// Under its path too: a pin saved before IDs moves to its ID only on the Artifacts page.
			for (const id of [savedArtifactKey(saved), artifactKey(saved)]) useArtifactsViewStore.getState().unpinArtifact(id);
			onDeleted?.();
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: session.cloud ? cloudSessionsQueryKey : workspaceQueryKeyForHost(hostId) }),
				...(local ? [queryClient.invalidateQueries({ queryKey: keptArtifactsQueryKey })] : []),
			]);
		},
	});
	const markdown = /\.(md|markdown)$/i.test(artifact.path);
	const openLabel = t(startsSession ? "artifacts.startSession" : "artifacts.openInSession");
	const OpenIcon = startsSession ? MessageSquarePlus : ArrowUpRight;
	const confirmDelete = () => {
		remove.reset();
		setConfirmingDelete(true);
	};
	const reveal = (targetId: OpenArtifactsTargetId) => {
		browser.reset();
		setCopyError("");
		open.mutate({ sessionId: session.id, targetId, path: artifact.path });
	};
	// The main process resolves the path inside the session's artifact
	// directory; a cloud session's file opens from its copy under ~/.ao.
	// A cloud open copies the session's files first; one at a time.
	const [cloudBrowserOpening, setCloudBrowserOpening] = useState(false);
	const openInBrowser = async () => {
		open.reset();
		setCopyError("");
		if (!session.cloud) {
			browser.mutate({ sessionId: session.id, path: artifact.path });
			return;
		}
		setCloudBrowserOpening(true);
		try {
			await openCloudArtifactsFolder(cloudClient, cloudBaseUrl, session.cloud.orgId, session.id, artifact, true);
		} catch (error) {
			setCopyError(error instanceof Error ? error.message : String(error));
		} finally {
			setCloudBrowserOpening(false);
		}
	};
	const browserOpening = browser.isPending || cloudBrowserOpening;
	const browserReadable = isBrowserArtifactPath(artifact.path);
	const revealCloud = async () => {
		open.reset();
		setCopyError("");
		try {
			if (!session.cloud) return;
			await openCloudArtifactsFolder(cloudClient, cloudBaseUrl, session.cloud.orgId, session.id, artifact);
		} catch (error) {
			setCopyError(error instanceof Error ? error.message : String(error));
		}
	};
	const readShownText = async (): Promise<string> => {
		if (previewVersion !== null) {
			const cloud = session.cloud ? { client: cloudClient, orgId: session.cloud.orgId } : undefined;
			const saved = await queryClient.fetchQuery(artifactVersionQueryOptions({ cloud, hostId, path: artifact.path, sessionId: session.id, version: previewVersion }));
			if (saved.truncated) throw new Error(t("artifacts.versionTooLargeToCopy"));
			return saved.content;
		}
		const detail = await queryClient.fetchQuery(sessionArtifactFileQueryOptions(session.id, artifact.path, artifact.rawUrl ?? cloudFileUrl, t("files.error.loadArtifact"), Boolean(session.cloud)));
		if (detail.binary) throw new Error(t("artifacts.notText"));
		return detail.contentTruncated ? readIssueContent() : detail.content;
	};
	const copy = async () => {
		open.reset();
		setCopyError("");
		try {
			await aoBridge.clipboard.writeText(await readShownText());
		} catch (error) {
			setCopyError(error instanceof Error ? error.message : String(error));
		}
	};
	const fileName = artifact.path.split("/").pop() || artifact.name;
	const readBytes = async (): Promise<Uint8Array> => {
		if (session.cloud) {
			if (!cloudFileUrl) throw new Error(t("artifacts.accessError"));
			return aoBridge.cloudArtifact.fetch(cloudFileUrl, MAX_READ_ARTIFACT_BYTES);
		}
		const url = artifactContentUrl(session.id, artifact.path, artifact.rawUrl ?? downloadUrl, undefined, hostId);
		if (!url) throw new Error(t("files.error.loadArtifact"));
		const response = await fetchWithIdleTimeout((target, init) => fetch(target, init), url);
		if (!response.ok) throw new Error(t("files.error.loadArtifact"));
		return readLimitedBody(response, MAX_READ_ARTIFACT_BYTES);
	};
	const transfer = async (send: (input: { name: string; bytes: Uint8Array }) => Promise<unknown>, superseded = () => false) => {
		open.reset();
		setCopyError("");
		try {
			const bytes = await readBytes();
			if (superseded()) return;
			await send({ name: fileName, bytes });
		} catch (error) {
			if (error instanceof Error && error.message.includes("Artifact is too large")) {
				setCopyError(t("artifacts.tooLargeToTransfer", { size: MAX_READ_ARTIFACT_BYTES / (1024 * 1024) }));
				return;
			}
			setCopyError(error instanceof Error ? error.message : String(error));
		}
	};
	const download = () => transfer(aoBridge.chatImage.save);
	const copyFile = () => {
		const order = ++latestFileCopy;
		return transfer(aoBridge.clipboard.writeFile, () => order !== latestFileCopy);
	};
	const issueActionLabel = t(viewingHistoricalVersion ? "issueArtifact.addLatest" : "issueArtifact.add");
	const canAddToIssue = !iconOnly && owner && !session.cloud?.shared && Boolean(issueArtifactType(artifact.path));
	const readIssueContent = async () => {
		const url = session.cloud ? cloudFileUrl : artifactContentUrl(session.id, artifact.path, artifact.rawUrl, undefined, hostId);
		if (!url) throw new Error(t("files.error.loadArtifact"));
		const response = session.cloud ? await cloudCpFetch(url) : await fetch(url);
		if (!response.ok) throw new Error(t("files.error.loadArtifact"));
		return new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
	};
	const mediaKind = fileMediaKind(artifact.path);
	const copyable = owner && !mediaKind;
	const readable = Boolean(session.cloud || artifact.rawUrl || downloadUrl);
	const downloadable = owner && readable;
	const fileCopyable = downloadable && (mediaKind === "image" || mediaKind === "video") && Boolean(window.ao?.clipboard.writeFile);
	/** Copies the artifact's public link, showing why below the menu if the clipboard refuses. */
	const copyPublicLink = async (url: string) => {
		setCopyError("");
		try {
			await aoBridge.clipboard.writeText(url);
			void captureRendererEvent("ao.artifacts.link_copied", { surface: "menu" });
		} catch (error) {
			setCopyError(error instanceof Error ? error.message : String(error));
		}
	};

	const error = open.error?.message || browser.error?.message || copyError;
	const resetOpen = open.reset;
	const resetBrowser = browser.reset;
	useEffect(() => {
		if (!error) return;
		const timer = setTimeout(() => {
			resetOpen();
			resetBrowser();
			setCopyError("");
		}, ERROR_CLEAR_MS);
		return () => clearTimeout(timer);
	}, [error, resetBrowser, resetOpen]);
	const menuTrigger = (
		<DropdownMenuTrigger asChild ref={filenameButton}>
			<Button
				aria-label={iconOnly ? `${t("files.moreFileActions")}: ${artifact.name}` : undefined}
				className={cn(!iconOnly && "min-w-0 gap-1 px-1.5", actionClassName)}
				size={iconOnly ? "icon-sm" : "sm"}
				title={iconOnly ? undefined : artifact.path}
				type="button"
				variant={iconOnly ? "quiet" : "ghost"}
			>
				{iconOnly ? (verticalDots ? <MoreVertical aria-hidden="true" className="size-icon-sm" /> : <Ellipsis aria-hidden="true" className="size-icon-sm" />) : (
					<>
						<span className="truncate">{artifact.name}</span>
						<ChevronDown aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" />
					</>
				)}
			</Button>
		</DropdownMenuTrigger>
	);
	return (
		<>
			{sidebar ? (
				<>
					{owner && onEdit && !fileMediaKind(artifact.path) ? (
						<Button aria-label={`${t("files.editFile")}: ${artifact.name}`} className={actionClassName} onClick={onEdit} size="icon-sm" type="button" variant="quiet">
							<Pencil aria-hidden="true" className="size-icon-sm" />
						</Button>
					) : null}
					{owner ? (
						<Button aria-label={`${t("artifacts.delete")}: ${artifact.name}`} className={actionClassName} onClick={confirmDelete} size="icon-sm" type="button" variant="destructive-ghost">
							<Trash2 aria-hidden="true" className="size-icon-sm" />
						</Button>
					) : null}
				</>
			) : null}
			{onTogglePin && !pinInMenu ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={`${t(pinned ? "artifacts.unpin" : "artifacts.pin")}: ${artifact.name}`}
							aria-pressed={pinned}
							className={actionClassName}
							onClick={onTogglePin}
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							{pinned ? <PinOff aria-hidden="true" className="size-icon-sm" /> : <Pin aria-hidden="true" className="size-icon-sm" />}
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{t(pinned ? "artifacts.unpin" : "artifacts.pin")}</TooltipContent>
				</Tooltip>
			) : null}
			{onOpenInSession ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={`${openLabel}: ${artifact.name}`}
							className={actionClassName}
							onClick={onOpenInSession}
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							<OpenIcon aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{openLabel}</TooltipContent>
				</Tooltip>
			) : null}
			<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
				{iconOnly ? (
					canShare && share ? (
						<ShareArtifactMenuPopover file={share} intent={shareIntent} name={artifact.name} onOpenChange={setShareOpen} open={shareOpen} revision={artifact.updatedAt}>
							<span className="inline-flex">{menuTrigger}</span>
						</ShareArtifactMenuPopover>
					) : <span className="inline-flex">{menuTrigger}</span>
				) : menuTrigger}
				<DropdownMenuContent
					align={iconOnly ? "end" : "start"}
					className="min-w-menu-trigger"
					data-browser-native-overlay="true"
					// Focus goes to the share panel, not back to the trigger, which would close it.
					onCloseAutoFocus={(event) => {
						if (!sharing.current) return;
						sharing.current = false;
						event.preventDefault();
					}}
				>
					{/* The caller's rows come first and end with their own separator, if any render. */}
					{children}
					{onTogglePin || onOpenInSession || canShare || published || canAddToIssue ? (
						<>
							{canShare && !published ? (
								<DropdownMenuItem onSelect={() => { sharing.current = true; setShareIntent("publish"); setShareOpen(true); }}>
									<Share aria-hidden="true" />
									{t("artifacts.share.publish")}
								</DropdownMenuItem>
							) : null}
							{artifact.shareUrl ? (
								<DropdownMenuItem onSelect={() => void copyPublicLink(artifact.shareUrl ?? "")}>
									<Link aria-hidden="true" />
									{t("artifacts.share.copyPublicLink")}
								</DropdownMenuItem>
							) : null}
							{canAddToIssue ? (
								<DropdownMenuItem onSelect={() => { sharing.current = true; setIssueOpener(filenameButton.current); }}>
									<ArrowUpRight aria-hidden="true" />
									{issueActionLabel}
								</DropdownMenuItem>
							) : null}
							{canShare && published ? (
								<DropdownMenuItem onSelect={() => { sharing.current = true; setShareIntent("unpublish"); setShareOpen(true); }}>
									<EyeOff aria-hidden="true" />
									{t("artifacts.share.unpublish")}
								</DropdownMenuItem>
							) : null}
							{onTogglePin ? (
								<DropdownMenuItem onSelect={onTogglePin}>
									{pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
									{t(pinned ? "artifacts.unpin" : "artifacts.pin")}
								</DropdownMenuItem>
							) : null}
							{onOpenInSession ? (
								<DropdownMenuItem onSelect={onOpenInSession}>
									<OpenIcon aria-hidden="true" />
									{openLabel}
								</DropdownMenuItem>
							) : null}
							<DropdownMenuSeparator />
						</>
					) : null}
					{local ? (
						<>
							<DropdownMenuItem onSelect={() => reveal("file-manager")}>
								<FolderOpen aria-hidden="true" />
								{t("artifacts.showIn", { name: fileManagerName() })}
							</DropdownMenuItem>
							{!sidebar ? (
								<>
									<DropdownMenuItem onSelect={() => reveal("terminal")}>
										<SquareTerminal aria-hidden="true" />
										{t("artifacts.showIn", { name: terminalName() })}
									</DropdownMenuItem>
									{browserReadable ? (
										<DropdownMenuItem disabled={browserOpening} onSelect={() => void openInBrowser()}>
											<ExternalLink aria-hidden="true" />
											{t("artifacts.openInBrowser")}
										</DropdownMenuItem>
									) : null}
								</>
							) : null}
						</>
					) : null}
					{session.cloud && owner ? (
						<>
							<DropdownMenuItem onSelect={() => void revealCloud()}>
								<FolderOpen aria-hidden="true" />
								{t("artifacts.showIn", { name: fileManagerName() })}
							</DropdownMenuItem>
							{!sidebar && browserReadable ? (
								<DropdownMenuItem disabled={browserOpening} onSelect={() => void openInBrowser()}>
									<ExternalLink aria-hidden="true" />
									{t("artifacts.openInBrowser")}
								</DropdownMenuItem>
							) : null}
						</>
					) : null}
					{owner ? (
						<>
							{(local || session.cloud) && ((!sidebar && copyable) || downloadable) ? <DropdownMenuSeparator /> : null}
							{!sidebar && copyable ? (
								<DropdownMenuItem onSelect={() => void copy()}>
									<Copy aria-hidden="true" />
									{t(markdown ? "artifacts.copyMarkdown" : "artifacts.copyContents")}
								</DropdownMenuItem>
							) : null}
							{fileCopyable ? (
								<DropdownMenuItem onSelect={() => void copyFile()}>
									<Copy aria-hidden="true" />
									{t(viewingHistoricalVersion ? "artifacts.copyLatestFile" : "artifacts.copyFile")}
								</DropdownMenuItem>
							) : null}
							{downloadable ? (
								<DropdownMenuItem onSelect={() => void download()}>
									<Download aria-hidden="true" />
									{t(viewingHistoricalVersion ? "artifacts.downloadLatest" : "artifacts.download")}
								</DropdownMenuItem>
							) : null}
						</>
					) : null}
					{!sidebar && owner ? (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								onSelect={confirmDelete}
								variant="destructive"
							>
								<Trash2 aria-hidden="true" />
								{t("artifacts.delete")}
							</DropdownMenuItem>
						</>
					) : null}
					{owner ? null : (
						<DropdownMenuLabel className="max-w-64 whitespace-normal font-normal text-muted-foreground">{t("artifacts.viewOnly")}</DropdownMenuLabel>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			{issueOpener && <GitHubIssueArtifactDialog actionLabel={issueActionLabel} returnFocus={issueOpener} name={fileName} readContent={readIssueContent} onClose={() => setIssueOpener(null)} />}
			<ConfirmDialog
				busy={remove.isPending}
				confirmLabel={t("artifacts.delete")}
				description={`${t(session.cloud ? "artifacts.deleteCloudDescription" : "artifacts.deleteDescription", { name: artifact.name })}${deletesLink ? ` ${t("artifacts.deletePublished")}` : ""}`}
				destructive
				error={remove.error?.message ?? null}
				onConfirm={() => remove.mutate()}
				onOpenChange={setConfirmingDelete}
				open={confirmingDelete}
				title={t("artifacts.deleteTitle")}
			/>
			{error ? (
				<span className={cn(
					"text-caption text-destructive",
					iconOnly
						? "absolute bottom-full right-0 mb-2 w-64 max-w-[calc(100vw-2rem)] rounded-md bg-popover p-2 shadow-md"
						: "min-w-0 truncate",
					errorClassName,
				)} role="alert" title={error}>
					{error}
				</span>
			) : null}
		</>
	);
}


type ArtifactActionsMenuProps = Parameters<typeof ArtifactActionsMenu>[0];

/**
 * An icon-only ArtifactActionsMenu for one card of a long list. The Artifacts
 * page draws one per artifact, and the menu, its tooltips, share popover and
 * delete dialog cost far more to mount than the buttons a closed menu shows.
 * Until the pointer or focus first enters the card (its `li`), this draws
 * those buttons with the markup the closed menu gives them and starts the same
 * queries; then it mounts the menu in their place and keeps it.
 *
 * Focus on a replaced button moves to its replacement before the next paint,
 * and a press that still reaches a replaced button, as a touch or a scripted
 * click can, is passed on to its replacement. A press on Pin or Open in
 * session that starts first keeps them in place until its click lands.
 */
export function DeferredArtifactActionsMenu(props: ArtifactActionsMenuProps) {
	const { t } = useTranslation();
	const { artifact, session, className, pinned = false, onTogglePin, pinInMenu = false, onOpenInSession, startsSession = false, verticalDots = false } = props;
	const [active, setActive] = useState(false);
	const pinRef = useRef<HTMLButtonElement>(null);
	const openRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLButtonElement>(null);
	const cardRef = useRef<HTMLElement | null>(null);
	// Each stand-in's place among its card's buttons, where its replacement goes.
	const places = useRef(new Map<HTMLButtonElement, number>());
	// What reached the stand-ins before the menu replaced them, to repeat on it.
	const replay = useRef<{ hover?: [place: number, move: PointerEvent]; focus?: number; presses: Array<[place: number, press: Press]> }>({ presses: [] });
	// The queries the menu starts, so it offers the same items when it first opens.
	useShareAvailable();
	useCloudMeUserId(Boolean(session.cloud));
	useCloudArtifactAccess(session, Boolean(session.cloud) && !props.downloadUrl);

	useEffect(() => {
		const clickers = [pinRef.current, openRef.current].filter((button): button is HTMLButtonElement => Boolean(button));
		const stand = [...clickers, menuRef.current].filter((button): button is HTMLButtonElement => Boolean(button));
		const card = menuRef.current?.closest("li") ?? menuRef.current?.parentElement?.parentElement ?? null;
		if (!card) return;
		cardRef.current = card;
		let activated = false;
		// A press on Pin or Open in session that began before the menu replaced
		// them. Both act on click, which the browser sends only to the button
		// pressed while it is still in the page, so the swap waits for the press.
		let held: HTMLButtonElement | null = null;
		let heldDown: PointerEvent | null = null;
		let heldUp: PointerEvent | null = null;
		let wanted = false;
		const activate = (event?: Event) => {
			if (activated) return;
			if (held) {
				wanted = true;
				return;
			}
			activated = true;
			const buttons = [...card.querySelectorAll("button")];
			for (const button of stand) places.current.set(button, buttons.indexOf(button));
			const focused = document.activeElement instanceof HTMLButtonElement ? places.current.get(document.activeElement) : undefined;
			if (focused !== undefined) replay.current.focus = focused;
			// A tooltip's hover delay starts on a move over its trigger; the move that
			// activated this went to a stand-in, so the replacement gets it, unless
			// the pointer leaves before then.
			const hovered = event?.type === "pointermove" && event.target instanceof Node
				? stand.find((button) => button.contains(event.target as Node))
				: undefined;
			if (hovered) {
				replay.current.hover = [places.current.get(hovered) ?? -1, event as PointerEvent];
				hovered.addEventListener("pointerleave", () => {
					replay.current.hover = undefined;
				}, { once: true });
			}
			card.removeEventListener("pointermove", activate);
			card.removeEventListener("focusin", activate);
			setActive(true);
		};
		const release = () => {
			if (!held) return;
			held = null;
			heldDown = null;
			heldUp = null;
			window.removeEventListener("pointerup", onPointerUp, true);
			window.removeEventListener("pointercancel", release, true);
			window.removeEventListener("pointerdown", afterPress, true);
			window.removeEventListener("pointermove", afterPress, true);
			window.removeEventListener("contextmenu", release, true);
			if (wanted) activate();
		};
		// Released over the button, a click follows; released elsewhere, none will.
		const onPointerUp = (event: PointerEvent) => {
			if (held && event.target instanceof Node && held.contains(event.target)) heldUp = event;
			else release();
		};
		// Once the press is over, the next pointer event means no click came.
		const afterPress = () => {
			if (heldUp) release();
		};
		const hold = (event: PointerEvent) => {
			const button = event.currentTarget as HTMLButtonElement;
			if (activated || held || event.button !== 0) {
				pass(event);
				return;
			}
			held = button;
			heldDown = event;
			heldUp = null;
			window.addEventListener("pointerup", onPointerUp, true);
			window.addEventListener("pointercancel", release, true);
			window.addEventListener("pointerdown", afterPress, true);
			window.addEventListener("pointermove", afterPress, true);
			window.addEventListener("contextmenu", release, true);
		};
		const pass = (event: Event) => {
			const button = event.currentTarget as HTMLButtonElement;
			const press: Press = event.type === "click" ? "click" : event as PointerEvent;
			// The held press is repeated whole, so its replacement sees what it would have.
			const gesture = held === button && press === "click" ? [heldDown, heldUp] : [];
			if (gesture.length) release();
			activate();
			const place = places.current.get(button) ?? -1;
			// Still in the page, the menu has yet to replace it: repeat the press once it has.
			if (button.isConnected) {
				for (const step of gesture) if (step) replay.current.presses.push([place, step]);
				replay.current.presses.push([place, press]);
			} else passOn(card, place, press);
		};
		card.addEventListener("pointermove", activate);
		card.addEventListener("focusin", activate);
		for (const button of stand) {
			if (clickers.includes(button)) button.addEventListener("pointerdown", hold);
			else button.addEventListener("pointerdown", pass);
			button.addEventListener("click", pass);
		}
		return () => {
			wanted = false;
			release();
			card.removeEventListener("pointermove", activate);
			card.removeEventListener("focusin", activate);
			for (const button of stand) {
				button.removeEventListener("pointerdown", hold);
				button.removeEventListener("pointerdown", pass);
				button.removeEventListener("click", pass);
			}
		};
	}, []);

	useLayoutEffect(() => {
		const card = cardRef.current;
		if (!active || !card) return;
		const { hover, focus, presses } = replay.current;
		replay.current = { presses: [] };
		if (hover) passOn(card, ...hover);
		// In the order a browser gives them: a press's pointerdown, then focus, then the rest.
		let refocus = focus !== undefined;
		const restoreFocus = () => {
			if (!refocus) return;
			refocus = false;
			const focused = document.activeElement;
			const button = card.querySelectorAll("button")[focus as number];
			if (button && (!focused || focused === document.body || !focused.isConnected)) button.focus();
		};
		for (const [place, press] of presses) {
			if (press === "click" || press.type !== "pointerdown") restoreFocus();
			passOn(card, place, press);
		}
		restoreFocus();
	}, [active]);

	if (active) return <ArtifactActionsMenu {...props} />;
	const actionClassName = cn(className);
	return (
		<>
			{onTogglePin && !pinInMenu ? (
				<Button
					ref={pinRef}
					aria-label={`${t(pinned ? "artifacts.unpin" : "artifacts.pin")}: ${artifact.name}`}
					aria-pressed={pinned}
					className={actionClassName}
					data-slot="tooltip-trigger"
					data-state="closed"
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					{pinned ? <PinOff aria-hidden="true" className="size-icon-sm" /> : <Pin aria-hidden="true" className="size-icon-sm" />}
				</Button>
			) : null}
			{onOpenInSession ? (
				<Button
					ref={openRef}
					aria-label={`${t(startsSession ? "artifacts.startSession" : "artifacts.openInSession")}: ${artifact.name}`}
					className={actionClassName}
					data-slot="tooltip-trigger"
					data-state="closed"
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					{startsSession ? <MessageSquarePlus aria-hidden="true" className="size-icon-sm" /> : <ArrowUpRight aria-hidden="true" className="size-icon-sm" />}
				</Button>
			) : null}
			<span className="inline-flex">
				<Button
					ref={menuRef}
					aria-expanded={false}
					aria-haspopup="menu"
					aria-label={`${t("files.moreFileActions")}: ${artifact.name}`}
					className={actionClassName}
					data-state="closed"
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					{verticalDots ? <MoreVertical aria-hidden="true" className="size-icon-sm" /> : <Ellipsis aria-hidden="true" className="size-icon-sm" />}
				</Button>
			</span>
		</>
	);
}

type Press = "click" | PointerEvent;

/** Sends a press that reached a stand-in to the button now in its place. */
function passOn(card: HTMLElement, place: number, event: Press) {
	const button = place < 0 ? undefined : card.querySelectorAll("button")[place];
	if (!button) return;
	if (event === "click") {
		button.click();
		return;
	}
	const Pointer = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
	button.dispatchEvent(new Pointer(event.type, {
		bubbles: true,
		cancelable: true,
		button: event.button,
		ctrlKey: event.ctrlKey,
		metaKey: event.metaKey,
		shiftKey: event.shiftKey,
		altKey: event.altKey,
		clientX: event.clientX,
		clientY: event.clientY,
		...("pointerType" in event ? { pointerType: event.pointerType, pointerId: event.pointerId, isPrimary: event.isPrimary } : {}),
	}));
}
