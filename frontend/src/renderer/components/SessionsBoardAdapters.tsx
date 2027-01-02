import { useWorkerLabels } from "./WorkerLabelContext";
import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
	scmUserAvatarUrl,
	SessionCardView,
	type BoardPullRequestLabels,
	type BoardPullRequestProgress,
	type BoardSessionPresentation,
	type BoardColumnLabels,
	type BoardUsagePresentation,
	type ProductUITranslator,
} from "@aoagents/product-ui";
import { Archive, Check, Copy, File, GitBranch, RotateCcw, Share2, Trash2 } from "@/components/app-icons";
import type { MessageKey } from "../i18n";
import { apiClient, apiErrorMessage } from "../lib/api-client";
import { usePointerRest } from "../hooks/usePointerRest";
import { warmArtifactHoverPreview } from "../lib/artifact-preview";
import { artifactTitle, sessionArtifactRow } from "../lib/artifacts";
import { aoBridge } from "../lib/bridge";
import { clientForHost } from "../lib/host-clients";
import { commitSessionRename } from "../lib/commit-session-rename";
import { MAX_SESSION_DISPLAY_NAME_LEN } from "../hooks/useSessionRename";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { keptArtifactsQueryKey } from "../hooks/useKeptArtifacts";
import { useSettings } from "../hooks/useSettings";
import { closeSessionLinks, countActiveLinks, sessionLinks, sessionLinksToDelete, sessionPublishedCheck, warnLinksStillLive } from "../lib/unpublish-artifacts";
import { sessionBranchPresentation } from "../lib/session-branch";
import { BranchNamingLabel } from "./BranchNamingLabel";
import { formatTimeCompact } from "../lib/format-time";
import { prBrowserUrl, sessionPRDisplaySummaries } from "../lib/pr-display";
import type { PRTabSection } from "../lib/pr-tabs";
import { sessionPRMix } from "../lib/session-pr-mix";
import { agentLabel } from "../lib/agent-options";
import type { SessionArtifact, WorkspaceSession } from "../types/workspace";
import { isOrchestratorSession, sessionDeliverables, trackerIssueLink } from "../types/workspace";
import { formatCPU, formatMemory, type SessionMemoryReading } from "../hooks/useSessionMemory";
import type { ChipTone } from "@aoagents/product-ui";
import { useSessionScmSummary } from "../hooks/useSessionScmSummary";
import { useSessionIssueLink } from "../hooks/useSessionIssueLink";
import {
	clearTerminateSessionState,
	useTerminateSessionState,
} from "../hooks/useTerminateSession";
import { cn } from "../lib/utils";
import { appI18n } from "../i18n";
import { AgentAvatar } from "./AgentAvatar";
import { ProductExternalLink } from "./ProductExternalLink";
import { CardPRLinkContext, SessionCardLink } from "./PRCardLink";
import { SessionArchiveDialog, type SessionArchiveChoice } from "./SessionArchiveDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { SessionContextMenuItems } from "./SessionContextMenuItems";
import { prefetchEditorHandoffState } from "../hooks/useEditorHandoff";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";
import { Input } from "./ui/input";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { ArtifactPreviewCard } from "./SessionLinkPreviewCard";
import { useHostShareLinks } from "./ShareArtifactPopover";
import { Checkbox } from "./ui/checkbox";
import { HoverCard, HoverCardTrigger } from "./ui/hover-card";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { someoneElseWorking, type SessionPerson } from "../lib/session-people";
import { SessionPeopleStack } from "./SessionPeople";
import { SessionOwnerTag } from "./SessionOwnerTag";
import { MovedHereNote } from "./MovedHereNote";
import { MovedToCloudNote } from "./MovedToCloudNote";
import { useSessionContentExpired } from "../stores/content-expired-sessions-store";
import { EASE_OUT, MOTION_S } from "@/lib/motion";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";

export function toBoardSessionPresentation(
	session: WorkspaceSession,
	issue = trackerIssueLink(session.issueId),
): BoardSessionPresentation {
	const provisioningStatus =
		session.provisionState === "provisioning"
			? {
					className: "text-status-working",
					indicatorClassName: "bg-status-working animate-status-pulse",
					label: `Starting ${agentLabel(session.provider)}…`,
					tone: "var(--color-status-working)",
				}
			: undefined;
	const failedStartStatus =
		session.provisionState === "failed"
			? {
					className: "text-status-exited",
					indicatorClassName: "bg-status-exited",
					label: "Start failed",
					tone: "var(--color-status-exited)",
				}
			: undefined;
	const importStatus = session.needsResume && !session.isTerminated
		? {
				className: "text-status-idle",
				indicatorClassName: "bg-status-idle",
				label: appI18n.t("session.importedNotOpened"),
				tone: "var(--color-status-idle)",
			}
		: undefined;
	return {
		activity: session.activity,
		branch: sessionBranchPresentation(session).branch,
		id: session.id,
		isTerminated: session.isTerminated,
		kanbanColumn: session.kanbanColumn,
		displayStatus: session.displayStatus,
		prMix: sessionPRMix(session),
		provider: session.provider,
		status: session.status,
		statusReadiness: session.statusReadiness,
		statusPresentation: provisioningStatus ?? failedStartStatus ?? importStatus,
		title: session.title,
		trackerIssue: issue,
		updatedAt: session.updatedAt,
		lastUserMessageAt: session.lastUserMessageAt,
		nextStep: session.nextStep,
		nextStepLinks: session.nextStepLinks,
	};
}

export function sessionsBoardLabels(t: TFunction, workerLabels: boolean): BoardColumnLabels {
	return {
		columnAria: (label) => workerLabels ? label : t("shell.sessionsAria", { label }),
	};
}

export function BoardSessionCardAdapter({
	backgroundTasks,
	me,
	participants,
	memory,
	memoryTone,
	onOpen,
	onOpenArtifact,
	onOpenArtifacts,
	onShare,
	onTerminate,
	openSessionFor,
	session,
}: {
	backgroundTasks?: ReactNode;
	/** Live reading of the session's process tree, for the card's resource chip. */
	memory?: SessionMemoryReading;
	/** Colour for the chip; neutral unless this card is part of the fix. */
	memoryTone?: ChipTone;
	onOpen: () => void;
	/** Opens the session with this artifact (by path) shown in the inspector. */
	onOpenArtifact?: (path: string) => void;
	onOpenArtifacts?: () => void;
	/** Opens the share dialog for this session; set only where this person can share it. */
	onShare?: () => void;
	onTerminate?: (choice: SessionArchiveChoice) => void;
	/** Opens a session the card's next step names; nothing for one it cannot. */
	openSessionFor?: (sessionId: string) => (() => void) | undefined;
	session: WorkspaceSession;
	/** The people in this session when it is shared. */
	participants?: readonly SessionPerson[];
	/** The signed-in cloud user, to tell their own work from someone else's. */
	me?: string;
}) {
	return (
		<DesktopSessionCard
			footer={backgroundTasks}
			me={me}
			participants={participants}
			memory={memory}
			memoryTone={memoryTone}
			onOpen={onOpen}
			onOpenArtifact={onOpenArtifact}
			onOpenArtifacts={onOpenArtifacts}
			onShare={onShare}
			onTerminate={onTerminate}
			openSessionFor={openSessionFor}
			session={session}
		/>
	);
}

/** The board card for a session, rendered static for a sidebar hover preview. */
export function SessionPreviewCardAdapter({
	onOpenPR,
	session,
}: {
	/** Opens one of the session's PRs in the app's PR view instead of the browser. */
	onOpenPR?: (url: string, section?: PRTabSection) => void;
	session: WorkspaceSession;
}) {
	return <DesktopSessionCard interactive={false} live={false} onOpenPR={onOpenPR} session={session} still />;
}


export function ArchivedSessionCardAdapter({
	hideTerminatedStatus = false,
	isRestoreDisabled,
	isRestoring,
	restoreAction,
	restoreError,
	session,
}: {
	hideTerminatedStatus?: boolean;
	isRestoreDisabled: boolean;
	isRestoring: boolean;
	restoreAction: (event: MouseEvent<HTMLButtonElement>) => void;
	restoreError?: string;
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const branch = sessionBranchPresentation(session).branch ?? "";
	// The control plane refused its restore for data retention: say so instead of offering Restore.
	const contentExpired = useSessionContentExpired(session.cloud ? session.id : undefined);
	return (
		<DesktopSessionCard
			hideTerminatedStatus={hideTerminatedStatus}
			action={
				<div className="flex items-center">
					{/* A session that moved (to Orchestrator Cloud, or a Cloud one to another computer) continues there; the footer says where. */}
					{contentExpired || session.movedTo || session.cloud?.movedAway ? null : (
						<ArchiveRestoreButton
							isDisabled={isRestoreDisabled}
							isRestoring={isRestoring}
							label={t("shell.restoreNamed", { title: session.title })}
							onClick={restoreAction}
						/>
					)}
					{/* The control plane owns a cloud session's record; this daemon cannot delete it. */}
					{session.cloud ? null : <ArchiveDeleteButton isDisabled={isRestoreDisabled || isRestoring} session={session} />}
				</div>
			}
			branchAction={
				branch ? (
					<CopyActionButton
						copiedLabel={t("shell.copiedBranchNamed", { branch })}
						copyLabel={t("shell.copyBranchNamed", { branch })}
						value={branch}
					/>
				) : undefined
			}
			footer={
				session.movedTo ? (
					<MovedToCloudNote session={session} className="border-t border-border px-2 py-1.5" />
				) : session.cloud?.movedAway ? (
					<MovedHereNote session={session} className="border-t border-border px-2 py-1.5" />
				) : (
					<ArchiveRestoreError message={contentExpired ? t("restoreUnavailable.contentExpired") : restoreError} />
				)
			}
			interactive={false}
			session={session}
		/>
	);
}

function DesktopSessionCard({
	me,
	participants,
	action,
	branchAction,
	footer,
	hideTerminatedStatus = false,
	interactive = true,
	live = true,
	memory,
	memoryTone,
	onOpen,
	onOpenArtifact,
	onOpenArtifacts,
	onOpenPR,
	onShare,
	onTerminate,
	openSessionFor,
	session,
	still = false,
}: {
	action?: ReactNode;
	branchAction?: ReactNode;
	footer?: ReactNode;
	hideTerminatedStatus?: boolean;
	interactive?: boolean;
	/** Fetch and follow the session's PRs and archive state (on by default). */
	live?: boolean;
	memory?: SessionMemoryReading;
	memoryTone?: ChipTone;
	onOpen?: () => void;
	onOpenArtifact?: (path: string) => void;
	onOpenArtifacts?: () => void;
	/** Opens a PR in the app's PR view; without it the card's PR links open in the browser. */
	onOpenPR?: (url: string, section?: PRTabSection) => void;
	onShare?: () => void;
	onTerminate?: (choice: SessionArchiveChoice) => void;
	openSessionFor?: (sessionId: string) => (() => void) | undefined;
	session: WorkspaceSession;
	participants?: readonly SessionPerson[];
	me?: string;
	still?: boolean;
}) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels();
	const queryClient = useQueryClient();
	const issue = useSessionIssueLink(session);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [renameOpen, setRenameOpen] = useState(false);
	const menuPrefetchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(menuPrefetchTimer.current), []);
	const summaries = sessionPRDisplaySummaries(
		session,
		useSessionScmSummary(session.id, live, session.cloud?.orgId, session.cloud?.orgId ? session.autoInjectCI === true : false, session.hostId).data?.prs,
	);
	const termination = useTerminateSessionState(session.id, session.hostId, live);
	// The card links PRs by their browser URL; the PR view keys them by the session's PR URL.
	const openPRFor = onOpenPR
		? (href: string) => {
			const pr = summaries.find((candidate) => prBrowserUrl(candidate) === href);
			return pr ? (section?: PRTabSection) => onOpenPR(pr.url, section) : undefined;
		}
		: null;
	// Archiving is the owner workspace's; a guest's archive would always be refused.
	const showTerminate = interactive && session.isTerminated !== true && !session.cloud?.shared && onTerminate;
	const keepTerminateVisible = session.status === "merged";
	const resourcePresentation = toResourcePresentation(memory, session.activity?.state === "active", memoryTone, t);
	const translate: ProductUITranslator = (key, values) => t(key as MessageKey, values);

	const terminationOverlay = showTerminate ? (
		<SessionArchiveDialog
			onConfirm={(choice) => {
				setConfirmOpen(false);
				onTerminate(choice);
			}}
			onOpenChange={setConfirmOpen}
			open={confirmOpen}
			session={session}
			trigger={
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="inline-flex">
							<Button
								aria-label={
									termination.isPending
										? t("shell.archivingNamedAria", { title: session.title })
										: t("shell.archiveNamed", { title: session.title })
								}
								className={cn(
									"rounded-sm",
									keepTerminateVisible || termination.isPending
										? "opacity-100 disabled:opacity-100"
										: "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
								)}
								onClick={(event) => {
									event.stopPropagation();
									clearTerminateSessionState(queryClient, session.id, session.hostId);
									// Always open the confirm; the modal owns its own dismissal.
									setConfirmOpen(true);
								}}
								loading={termination.isPending}
								size="icon-sm"
								type="button"
								variant="quiet"
							>
								<Archive className="size-icon-sm" aria-hidden="true" />
							</Button>
						</span>
					</TooltipTrigger>
					<TooltipContent side="bottom">
						{termination.isPending ? t(workerLabels ? "worker.archiving" : "shell.archivingSession") : t(workerLabels ? "worker.archive" : "shell.archiveSession")}
					</TooltipContent>
				</Tooltip>
			}
		/>
	) : undefined;

	// Share sits beside Archive and shows the same way: on hover or focus.
	const share = interactive && onShare ? onShare : undefined;
	const shareButton = share ? (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-label={t("share.titleNamed", { name: session.title })}
					className="rounded-sm pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
					onClick={(event) => {
						event.stopPropagation();
						share();
					}}
					size="icon-sm"
					type="button"
					variant="quiet"
					data-board-share-session=""
				>
					<Share2 className="size-icon-sm" aria-hidden="true" />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{t("share.button")}</TooltipContent>
		</Tooltip>
	) : null;
	const people = participants && participants.length > 0 ? participants : undefined;

	const sessionCard = (
		<SessionCardView
			action={action}
			artifacts={
				interactive && onOpenArtifact ? (
					<BoardArtifactLinks artifacts={sessionDeliverables(session)} onOpen={onOpenArtifact} onOpenInspector={onOpenArtifacts} session={session} />
				) : undefined
			}
			branchAction={branchAction}
			branchLabel={sessionBranchPresentation(session).naming ? <BranchNamingLabel /> : undefined}
			branchIcon={<GitBranch aria-hidden="true" className="size-icon-xs shrink-0" />}
			error={termination.error ?? undefined}
			externalLink={openPRFor ? SessionCardLink : ProductExternalLink}
			footer={
				<>
					{footer}
				</>
			}
			interactive={interactive}
			labels={{
				formatTime: formatTimeCompact,
				intakeIssue: (id) => t("shell.intakeIssue", { id }),
				issue: (id) => t("shell.issueLink", { id }),
				pr: pullRequestLabels(t),
				updatedAt: (timestamp: string) =>
					t("shell.lastMessageAt", { time: formatTimeCompact(timestamp) }),
			}}
			onOpen={onOpen}
			openSessionFor={openSessionFor}
			resource={resourcePresentation}
			overlay={people || shareButton ? (
				<span className="inline-flex items-center gap-1">
					{/* The circles open the same share dialog, as they do in the session header. */}
					{people ? <SessionPeopleStack people={people} me={me} onActivate={share} /> : null}
					{shareButton}
					{terminationOverlay}
				</span>
			) : terminationOverlay}
			prs={summaries.map((pr) => ({
				commentCount: pr.review.unresolvedBy.reduce((count, reviewer) => count + reviewer.count, 0),
				number: pr.number,
				reviewers: Array.from(
					new Map(
						pr.review.unresolvedBy.map((reviewer) => [reviewer.reviewerId, reviewer]),
					).values(),
				).map((reviewer) => ({
					avatarUrl: scmUserAvatarUrl(pr.provider, prBrowserUrl(pr), reviewer.reviewerId),
					id: reviewer.reviewerId,
				})),
				state: pr.state,
				url: prBrowserUrl(pr),
			}))}
			renderAvatar={(provider) => <AgentAvatar provider={provider} />}
			tag={session.cloud?.requestedBy ? <SessionOwnerTag session={session} /> : undefined}
			session={
				hideTerminatedStatus
					? hideTerminatedCardStatus(toBoardSessionPresentation(session, issue))
					: withSharedWorkStatus(toBoardSessionPresentation(session, issue), participants, me, t)
			}
			still={still}
			translate={translate}
		/>
	);
	const card = openPRFor ? <CardPRLinkContext.Provider value={openPRFor}>{sessionCard}</CardPRLinkContext.Provider> : sessionCard;
	if (!interactive) return card;
	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					{/* The menu opens on its final rows: its data is read when the pointer
					    rests on the card, or at once on a press or focus. */}
					<div
						onFocusCapture={() => prefetchEditorHandoffState(queryClient, session)}
						onPointerDownCapture={() => prefetchEditorHandoffState(queryClient, session)}
						onPointerEnter={() => {
							clearTimeout(menuPrefetchTimer.current);
							menuPrefetchTimer.current = setTimeout(() => prefetchEditorHandoffState(queryClient, session), 100);
						}}
						onPointerLeave={() => clearTimeout(menuPrefetchTimer.current)}
					>
						{card}
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent className="w-48">
					<SessionContextMenuItems
						onArchive={showTerminate ? () => {
							clearTerminateSessionState(queryClient, session.id, session.hostId);
							setConfirmOpen(true);
						} : undefined}
						// The daemon does not rename an orchestrator (the Graph and Gantt views show its card).
						onRename={isOrchestratorSession(session) ? undefined : () => setRenameOpen(true)}
						session={session}
					/>
				</ContextMenuContent>
			</ContextMenu>
			<SessionRenameDialog onOpenChange={setRenameOpen} open={renameOpen} session={session} />
		</>
	);
}

/** A card has no title to edit in place, so the board renames through a small dialog. */
export function SessionRenameDialog({
	onOpenChange,
	open,
	session,
}: {
	onOpenChange: (open: boolean) => void;
	open: boolean;
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const inputRef = useRef<HTMLInputElement>(null);
	const [draft, setDraft] = useState(session.title);
	// Start each opening from the current title, but keep what is typed if the
	// title changes while the dialog is open.
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) setDraft(session.title);
	}
	useEffect(() => {
		if (!open) return;
		// The confirm dialog focuses its button on open; the name field should win.
		const frame = requestAnimationFrame(() => inputRef.current?.select());
		return () => cancelAnimationFrame(frame);
	}, [open]);
	const name = draft.trim();
	// The card shows the new title as the dialog closes; a failure rolls it back
	// and says so in a toast.
	const save = () => {
		onOpenChange(false);
		void commitSessionRename(queryClient, session, name);
	};
	return (
		<ConfirmDialog
			confirmDisabled={!name}
			confirmLabel={t("shell.rename")}
			description={null}
			onConfirm={save}
			onOpenChange={onOpenChange}
			open={open}
			title={t("shell.renameSession", { title: session.title })}
		>
			<Input
				aria-label={t("shell.renameSession", { title: session.title })}
				maxLength={MAX_SESSION_DISPLAY_NAME_LEN}
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" || event.nativeEvent.isComposing || !name) return;
					event.preventDefault();
					save();
				}}
				ref={inputRef}
				value={draft}
			/>
		</ConfirmDialog>
	);
}

export const BOARD_ARTIFACT_LIMIT = 2;
export const BOARD_ARTIFACT_EXPANDED_LIMIT = 10;
const BOARD_ARTIFACT_HOVER_DELAY = 300;

/** The session's most recently updated artifacts, newest first. */
export function latestSessionArtifacts(artifacts: SessionArtifact[], limit = BOARD_ARTIFACT_LIMIT): SessionArtifact[] {
	return [...artifacts]
		.sort(
			(a, b) =>
				(Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.path.localeCompare(b.path),
		)
		.slice(0, limit);
}

function BoardArtifactLinks({
	artifacts,
	onOpen,
	onOpenInspector,
	session,
}: {
	artifacts: SessionArtifact[];
	onOpen: (path: string) => void;
	onOpenInspector?: () => void;
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const [previewPath, setPreviewPath] = useState<string | null>(null);
	const queryClient = useQueryClient();
	const rest = usePointerRest();
	const suppressedPointer = useRef<{ x: number; y: number } | null>(null);
	const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const listId = useId();
	const reduceMotion = useReducedMotion();
	const cancelPendingPreview = () => {
		if (previewTimer.current !== null) clearTimeout(previewTimer.current);
		previewTimer.current = null;
	};
	useEffect(() => () => {
		if (previewTimer.current !== null) clearTimeout(previewTimer.current);
	}, []);
	if (artifacts.length === 0) return null;
	const sorted = latestSessionArtifacts(artifacts, BOARD_ARTIFACT_EXPANDED_LIMIT);
	const latest = sorted.slice(0, expanded ? BOARD_ARTIFACT_EXPANDED_LIMIT : BOARD_ARTIFACT_LIMIT);
	return (
		<div
			className="flex min-w-0 flex-col gap-0.5 font-sans text-caption"
			data-testid="board-session-artifacts"
			onPointerLeave={() => {
				cancelPendingPreview();
				suppressedPointer.current = null;
			}}
		>
			<div className="flex min-w-0 flex-col" id={listId}>
				<AnimatePresence initial={false}>
					{latest.map((artifact) => (
						<motion.div
							key={artifact.path}
							initial={{ height: 0, opacity: 0 }}
							animate={{ height: "auto", opacity: 1 }}
							exit={{ height: 0, opacity: 0 }}
							transition={{ duration: reduceMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
							className="flex min-w-0 flex-col overflow-hidden"
						>
							<HoverCard
								openDelay={BOARD_ARTIFACT_HOVER_DELAY}
								open={previewPath === artifact.path}
								onOpenChange={(open) => {
									if (open && !suppressedPointer.current) setPreviewPath(artifact.path);
									else if (!open) setPreviewPath((current) => current === artifact.path ? null : current);
								}}
							>
								<HoverCardTrigger asChild>
									<Pressable
										aria-label={t("shell.openArtifactNamed", { name: artifactTitle(artifact.name) })}
										data-telemetry-id="board.artifact_link"
										className="flex min-w-0 max-w-full items-center gap-1.5 self-start rounded-sm py-0.5 text-foreground hover:underline"
										onFocus={() => {
											cancelPendingPreview();
											suppressedPointer.current = null;
										}}
										onPointerEnter={() => rest.start(() => warmArtifactHoverPreview(sessionArtifactRow(session, artifact), queryClient))}
										onPointerLeave={() => {
											rest.stop();
											cancelPendingPreview();
										}}
										onPointerMove={(event) => {
											const pointer = suppressedPointer.current;
											if (!pointer) return;
											cancelPendingPreview();
											if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 4) return;
											previewTimer.current = setTimeout(() => {
												previewTimer.current = null;
												suppressedPointer.current = null;
												setPreviewPath(artifact.path);
											}, BOARD_ARTIFACT_HOVER_DELAY);
										}}
										onClick={(event) => {
											event.stopPropagation();
											onOpen(artifact.path);
										}}
										type="button"
									>
										<File aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" />
										<span className="-my-[0.15em] truncate py-[0.15em] leading-none">{artifactTitle(artifact.name)}</span>
									</Pressable>
								</HoverCardTrigger>
								<ArtifactPreviewCard artifact={artifact} session={session} />
							</HoverCard>
						</motion.div>
					))}
				</AnimatePresence>
			</div>
			{artifacts.length > BOARD_ARTIFACT_LIMIT ? (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
					<Pressable
						data-telemetry-id="board.artifact_list_toggle"
						aria-controls={listId}
						aria-expanded={expanded}
						className="self-start rounded-sm py-0.5 text-muted-foreground hover:text-foreground hover:underline"
						onClick={(event) => {
							event.stopPropagation();
							cancelPendingPreview();
							suppressedPointer.current = { x: event.clientX, y: event.clientY };
							setPreviewPath(null);
							setExpanded(!expanded);
						}}
						type="button"
					>
						{expanded ? t("shell.showLess") : t("shell.moreArtifacts", { count: artifacts.length - BOARD_ARTIFACT_LIMIT })}
					</Pressable>
					{expanded && artifacts.length > BOARD_ARTIFACT_EXPANDED_LIMIT && onOpenInspector ? (
						<Pressable
							data-telemetry-id="board.open_artifacts"
							className="rounded-sm py-0.5 text-muted-foreground hover:text-foreground hover:underline"
							onClick={(event) => {
								event.stopPropagation();
								onOpenInspector();
							}}
							type="button"
						>
							{t("shell.openArtifactsInInspector")}
						</Pressable>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/**
 * While someone else in a shared session is writing to the agent, the card's
 * one status line says so, in the working color. A provisioning or failed
 * start keeps its own line.
 */
export function withSharedWorkStatus(
	session: BoardSessionPresentation,
	participants: readonly SessionPerson[] | undefined,
	me: string | undefined,
	t: TFunction,
): BoardSessionPresentation {
	const working = participants ? someoneElseWorking(participants, me) : undefined;
	if (!working || session.statusPresentation) return session;
	return {
		...session,
		statusPresentation: {
			className: "text-status-working",
			indicatorClassName: "bg-status-working",
			label: t("board.shared.working", { name: working.name || t("chat.shared.someone") }),
		},
	};
}

function hideTerminatedCardStatus(session: BoardSessionPresentation): BoardSessionPresentation {
	const terminated =
		session.displayStatus === "Terminated" ||
		(session.status === "terminated" && !session.displayStatus);
	if (!terminated) return session;
	return {
		...session,
		displayStatus: undefined,
		// No red tint either: the card reads like every other ended session.
		plainSurface: true,
		statusPresentation: {
			className: "hidden",
			indicatorClassName: "hidden",
			label: "",
			tone: "transparent",
		},
	};
}

function pullRequestLabels(t: TFunction): BoardPullRequestLabels {
	return {
		more: (count) => t("pr.checks.more", { count }),
		progress: (progress) => pullRequestProgressLabel(progress, t),
		short: t("pr.short"),
		showLess: t("shell.showLess"),
		states: {
			closed: t("pr.state.closed"),
			draft: t("pr.state.draft"),
			merged: t("pr.state.merged"),
			open: t("pr.state.open"),
		},
	};
}

function pullRequestProgressLabel(
	{ closed, draft, merged, open, total }: BoardPullRequestProgress,
	t: TFunction,
): string {
	return [
		t("pr.progress.merged", { count: total, merged }),
		open > 0 ? t("pr.progress.open", { count: open }) : undefined,
		draft > 0 ? t("pr.progress.draft", { count: draft }) : undefined,
		closed > 0 ? t("pr.progress.closed", { count: closed }) : undefined,
	]
		.filter((part): part is string => part !== undefined)
		.join(" · ");
}

/** "1.4 GB · 82%" while working, just "240 MB" while idle: an idle agent is
 * always at 0% and printing it is noise. */
function toResourcePresentation(
	memory: SessionMemoryReading | undefined,
	working: boolean,
	tone: ChipTone | undefined,
	t: TFunction,
): (BoardUsagePresentation & { tone?: ChipTone }) | undefined {
	if (!memory || memory.rssBytes <= 0) return undefined;
	const size = formatMemory(memory.rssBytes);
	if (!working) {
		return { accessibleLabel: t("shell.sessionMemoryAria", { size }), compactLabel: size, tone };
	}
	const cpu = formatCPU(memory.cpuPercent);
	return {
		accessibleLabel: t("shell.sessionResourceAria", { size, cpu }),
		compactLabel: `${size} · ${cpu}`,
		tone,
	};
}

/**
 * Permanently deletes an archived session. A worktree still on disk is cleaned
 * up first the way session cleanup does it, never forced: uncommitted work
 * refuses the delete, and the dialog says why.
 */
function ArchiveDeleteButton({
	isDisabled,
	session,
}: {
	isDisabled: boolean;
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	return (
		<>
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="inline-flex">
						<Button
							aria-label={t("shell.deleteSessionNamed", { title: session.title })}
							className="size-control-board-sm"
							size="none"
							variant="destructive-ghost"
							disabled={isDisabled}
							onClick={(event) => {
								event.stopPropagation();
								setOpen(true);
							}}
							type="button"
						>
							<Trash2 className="size-icon-sm" aria-hidden="true" />
						</Button>
					</span>
				</TooltipTrigger>
				<TooltipContent side="top">{t("shell.deleteSession")}</TooltipContent>
			</Tooltip>
			<DeleteArchivedSessionDialog onOpenChange={setOpen} open={open} session={session} />
		</>
	);
}

/** The confirm behind every "delete permanently" on an archived session. */
export function DeleteArchivedSessionDialog({
	onDeleted,
	onOpenChange,
	open,
	session,
}: {
	onDeleted?: () => void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels(session);
	const queryClient = useQueryClient();
	const [deleting, setDeleting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [deleteArtifacts, setDeleteArtifacts] = useState(false);
	// Each opening starts without the last attempt's error, keeping the artifacts.
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setError(null);
			setDeleteArtifacts(false);
		}
	}
	const released = session.workspaceCleanup === "removed" || session.workspaceCleanup === "not_applicable";
	const baseUrl = useSettings().settings?.cloudControlPlaneUrl ?? "";
	const listedCount = sessionPublishedCheck(session, useHostShareLinks()).known;
	const { data: links } = useQuery({
		queryKey: ["session-links", session.hostId ?? "", session.id],
		queryFn: () => sessionLinks(session),
		enabled: open,
		staleTime: 0,
	});
	// This computer's session keeps its artifacts unless the box is checked;
	// they stay on the Artifacts page. A remote host's are deleted with it.
	const keepable = !session.hostId;
	const artifactCount = sessionDeliverables(session).length;
	const checkboxId = useId();
	// An empty or stale list is no proof the folder is empty; the daemon deletes
	// a session without files plainly.
	const keeping = keepable && !deleteArtifacts;
	// Kept files keep their links; a file already gone loses its link either way.
	const stoppingCount = links && countActiveLinks(baseUrl, keeping ? links.filter((link) => link.missing) : links);
	const publishedCount = stoppingCount ?? (keeping ? 0 : listedCount);
	const confirmDelete = async () => {
		setDeleting(true);
		setError(null);
		try {
			// Read first, so a failed read stops the delete; unpublished only once it succeeded.
			const deletedLinks = await sessionLinksToDelete(baseUrl, session);
			const { error: deleteError } = await (session.hostId ? clientForHost(session.hostId) : apiClient).DELETE("/api/v1/sessions/{sessionId}", {
				params: { path: { sessionId: session.id }, query: { cleanup: true, ...(keeping ? { keepArtifacts: true } : {}) } },
			});
			if (deleteError) {
				setError(apiErrorMessage(deleteError, t(workerLabels ? "worker.deleteFailed" : "deleteSession.failed")));
				return;
			}
			// Kept files keep their threads; deleted ones take them along.
			if (!keeping) useArtifactCommentsStore.getState().pruneSession(session.id, session.hostId);
			onOpenChange(false);
			onDeleted?.();
			warnLinksStillLive(t, await closeSessionLinks(baseUrl, keeping ? deletedLinks.filter((link) => link.missing) : deletedLinks));
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(session.hostId) }),
				...(keepable ? [queryClient.invalidateQueries({ queryKey: keptArtifactsQueryKey })] : []),
			]);
		} catch (err) {
			setError(err instanceof Error ? err.message : t(workerLabels ? "worker.deleteFailed" : "deleteSession.failed"));
		} finally {
			setDeleting(false);
		}
	};
	const body = keepable
		? released ? t("deleteSession.bodyKeep") : t("deleteSession.bodyKeepCleanup")
		: released ? t("deleteSession.body") : t("deleteSession.bodyCleanup");
	return (
		<ConfirmDialog
			busy={deleting}
			confirmAriaLabel={t(workerLabels ? "shell.deleteSession" : "deleteSession.confirmAria")}
			busyLabel={t("deleteSession.deleting")}
			confirmLabel={t("deleteSession.confirm")}
			description={body}
			destructive
			error={error}
			onConfirm={() => void confirmDelete()}
			onOpenChange={onOpenChange}
			open={open}
			title={t(workerLabels ? "worker.deleteDialog" : "deleteSession.dialog")}
		>
			{keepable && artifactCount > 0 ? (
				<div className="flex items-start gap-2">
					<Checkbox
						id={checkboxId}
						className="mt-0.5"
						checked={deleteArtifacts}
						onCheckedChange={(next) => setDeleteArtifacts(next === true)}
					/>
					<div className="min-w-0 text-control leading-5">
						<label htmlFor={checkboxId} className="text-foreground">
							{t("deleteSession.deleteArtifacts", { count: artifactCount })}
						</label>
						<p className="text-settings-muted">
							{deleteArtifacts
								? publishedCount > 0 ? t("deleteSession.published", { count: publishedCount }) : t("deleteSession.deleteArtifactsHint", { count: artifactCount })
								: t("deleteSession.keepArtifactsHint", { count: artifactCount })}
						</p>
						{keeping ? <p className="text-settings-muted">{t("deleteSession.keepsFinalVersion", { count: artifactCount })}</p> : null}
						{keeping && publishedCount > 0 ? <p className="text-settings-muted">{t("deleteSession.published", { count: publishedCount })}</p> : null}
					</div>
				</div>
			) : publishedCount > 0 ? (
				<p className="text-control leading-5 text-foreground">{t("deleteSession.published", { count: publishedCount })}</p>
			) : null}
		</ConfirmDialog>
	);
}

function ArchiveRestoreButton({
	label,
	onClick,
	isRestoring,
	isDisabled,
}: {
	label: string;
	onClick: (event: MouseEvent<HTMLButtonElement>) => void;
	isRestoring: boolean;
	isDisabled: boolean;
}) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels();
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex">
					<Button
						aria-label={label}
						className="size-control-board-sm"
						size="none"
						variant="quiet"
						loading={isRestoring}
						disabled={isDisabled}
						onClick={onClick}
						type="button"
					>
						<RotateCcw className="size-icon-sm" aria-hidden="true" />
					</Button>
				</span>
			</TooltipTrigger>
			<TooltipContent side="top">
				{isRestoring ? t(workerLabels ? "artifacts.history.restoring" : "shell.restoringSession") : t(workerLabels ? "archiveModal.restore" : "shell.restoreSession")}
			</TooltipContent>
		</Tooltip>
	);
}

function ArchiveRestoreError({ message }: { message?: string }) {
	return message ? (
		<div className="border-t border-border px-2 py-1.5 text-caption text-destructive" role="alert">
			{message}
		</div>
	) : null;
}

function CopyActionButton({
	copiedLabel,
	copyLabel,
	value,
}: {
	copiedLabel: string;
	copyLabel: string;
	value: string;
}) {
	const [copied, setCopied] = useState(false);
	const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (copiedTimeoutRef.current !== null) clearTimeout(copiedTimeoutRef.current);
		},
		[],
	);
	const buttonLabel = copied ? copiedLabel : copyLabel;
	const copyValue = async (event: MouseEvent<HTMLButtonElement>) => {
		event.stopPropagation();
		try {
			await aoBridge.clipboard.writeText(value);
		} catch {
			return;
		}
		setCopied(true);
		if (copiedTimeoutRef.current !== null) clearTimeout(copiedTimeoutRef.current);
		copiedTimeoutRef.current = setTimeout(() => {
			setCopied(false);
			copiedTimeoutRef.current = null;
		}, 1_500);
	};
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-label={buttonLabel}
					className="size-4 rounded-sm"
					size="none"
					variant="quiet"
					onClick={(event) => void copyValue(event)}
					type="button"
				>
					{copied ? (
						<Check className="size-icon-xs text-success" aria-hidden="true" />
					) : (
						<Copy className="size-icon-xs" aria-hidden="true" />
					)}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{buttonLabel}</TooltipContent>
		</Tooltip>
	);
}
