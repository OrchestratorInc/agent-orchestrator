import { limitBoardPullRequests } from "@aoagents/product-ui";
import { hasArtifactPicture, isSnapshotPreview } from "../lib/artifact-preview";
import { artifactTitle, sessionArtifactRow, type ArtifactRow } from "../lib/artifacts";
import { artifactFileIcon, artifactTypeLabel } from "./artifact-file-icon";
import { useContext, useMemo } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { formatTimeCompact } from "../lib/format-time";
import { cn } from "../lib/utils";
import { artifactAtPath } from "../../../../packages/shared/artifacts/deliverables";
import { linkReachesElsewhere, useLinkedPlaceState, useListedSession, type ListedSession } from "../lib/listed-session";
import { parseArtifactLink, parseSessionLink, type SessionLinkTarget } from "../lib/session-links";
import { getSessionStatusDotView, getSessionStatusView } from "../lib/session-presentation";
import { prCanMerge, prCardPresentation, prMergeRoute, sessionPRDisplaySummaries, type PRDisplayTone } from "../lib/pr-display";
import { useSessionLinkSource, type SessionLinkSource } from "../lib/use-session-link-navigation";
import { isOrchestratorSession, isProjectBotWorkspace, worksOutOfSight, type SessionArtifact, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { AgentAvatar } from "./AgentAvatar";
import { ArtifactSnapshotThumbnail } from "./ArtifactSnapshotThumbnail";
import { ArtifactThumbnail } from "./ArtifactThumbnail";
import { BotMascot } from "./bots/BotMascot";
import { PreviewCard, PreviewCardContent, PreviewCardDescription, PreviewCardPicture } from "./PreviewCard";
import { showsInV2 } from "./projectbots/ProjectBotsSidebar";
import { formatBytes } from "./ReadOnlyFileView";
import { HoverCardContent, useHoverCardDismiss } from "./ui/hover-card";
import { Skeleton } from "./ui/skeleton";

const prToneClasses = {
	neutral: { dot: "bg-status-idle", text: "text-muted-foreground" },
	passive: { dot: "bg-status-idle", text: "text-muted-foreground" },
	success: { dot: "bg-status-ready", text: "text-status-ready" },
	merged: { dot: "bg-status-merged", text: "text-status-merged" },
	review: { dot: "bg-status-in-review", text: "text-status-in-review" },
	warning: { dot: "bg-status-needs-you", text: "text-status-needs-you" },
	error: { dot: "bg-destructive", text: "text-destructive" },
} as const;

const SESSION_CARD_CLASS = "max-h-(--radix-hover-card-content-available-height) w-90 overflow-y-auto";
const SESSION_NOTE_CLASS = cn(SESSION_CARD_CLASS, "p-3");

/** Where a session link's card opens, and one extra line it shows under the status. */
export type SessionLinkPreview = {
	side?: "top" | "bottom";
	align?: "start" | "center";
	/** A line the link's own surface has no room for, clamped to two lines. */
	detail?: string;
};

type CardPlacement = Pick<SessionLinkPreview, "side" | "align">;

function LoadingCard({ side, align }: CardPlacement) {
	const { t } = useTranslation();
	return (
		<HoverCardContent collisionPadding={8} sideOffset={6} side={side} align={align} className={SESSION_NOTE_CLASS}>
			<div role="status" aria-label={t("session.statusChecking")} className="flex items-center gap-2">
				<Skeleton className="size-6 shrink-0 rounded-md" />
				<div className="min-w-0 flex-1 space-y-1.5"><Skeleton className="h-3 w-32" /><Skeleton className="h-2.5 w-24" /></div>
			</div>
		</HoverCardContent>
	);
}

function UnavailableCard({ side, align }: CardPlacement) {
	const { t } = useTranslation();
	return (
		<HoverCardContent collisionPadding={8} sideOffset={6} side={side} align={align} className={SESSION_NOTE_CLASS}>
			<p role="status" className="text-xs font-medium text-foreground">{t("session.statusUnavailable")}</p>
		</HoverCardContent>
	);
}

function ErrorCard({ side, align }: CardPlacement) {
	const { t } = useTranslation();
	return (
		<HoverCardContent collisionPadding={8} sideOffset={6} side={side} align={align} className={SESSION_NOTE_CLASS}>
			<div role="alert" className="space-y-0.5">
				<p className="text-xs font-medium text-foreground">{t("session.statusUnavailable")}</p>
				<p className="text-caption leading-4 text-muted-foreground">{t("shell.couldNotLoadSessions")}</p>
			</div>
		</HoverCardContent>
	);
}

function statusDot(session: WorkspaceSession, orchestratorV2: boolean) {
	const dot = getSessionStatusDotView(session);
	return cn("size-1.5 shrink-0 rounded-full", dot.className, dot.breathe && !worksOutOfSight(session, orchestratorV2) && "animate-status-pulse");
}

function compactPRStatus(
	pr: ReturnType<typeof sessionPRDisplaySummaries>[number],
	t: TFunction,
): { label: string; tone: PRDisplayTone } {
	const primary = prCardPresentation(pr).primary;
	if (pr.state === "merged" || pr.state === "closed" || pr.state === "draft") return primary;
	if (prCanMerge(pr)) {
		// Ready, but only a maintainer can merge it: not this person's "ready to merge".
		return prMergeRoute(pr) === "maintainer"
			? { label: t("pr.card.readyForMaintainer"), tone: "neutral" }
			: { label: t("pr.card.readyToMerge"), tone: "success" };
	}
	const blocked = pr.ci.state === "failing"
		|| pr.mergeability.state === "conflicting"
		|| pr.mergeability.state === "blocked"
		|| pr.mergeability.state === "unstable"
		|| pr.review.decision === "changes_requested"
		|| pr.review.decision === "review_required"
		|| pr.review.hasUnresolvedHumanComments;
	return blocked
		? { label: t("pr.merge.blocked"), tone: primary.tone }
		: { label: t("pr.card.open"), tone: "neutral" };
}

function SessionCardBody({ session, workspace, detail }: { session: WorkspaceSession; workspace?: WorkspaceSummary; detail?: string }) {
	const { t } = useTranslation();
	const mode = useOrchestratorMode(isOrchestratorSession(session));
	const orchestratorV2 = mode === "v2";
	const bot = workspace && isOrchestratorSession(session) && showsInV2(workspace, mode) && isProjectBotWorkspace(workspace) ? workspace.identity : undefined;
	const prs = useMemo(() => sessionPRDisplaySummaries(session), [session]);
	const { visible: visiblePRs, hiddenCount: hiddenPRCount } = useMemo(() => limitBoardPullRequests(prs), [prs]);
	const status = session.statusReadiness === "unavailable"
		? t("session.statusUnavailable")
		: session.needsResume && !session.isTerminated
			? t("session.importedNotOpened")
			: session.displayStatus || getSessionStatusView(session.status, t).label;
	return (
		<PreviewCard
			role="status"
			aria-label={`${session.title}, ${status}`}
			icon={bot ? <BotMascot color={bot.color} /> : <AgentAvatar provider={session.provider} />}
			title={session.title}
			meta={[session.workspaceName, session.updatedAt && formatTimeCompact(session.updatedAt)].filter(Boolean).join(" · ")}
		>
			<div className="flex min-w-0 flex-col gap-2.5 text-xs">
				<div className="flex min-w-0 items-center gap-1.5">
					<span aria-hidden="true" className={statusDot(session, orchestratorV2)} />
					<span className="ink-trim min-w-0 truncate text-foreground">{status}</span>
				</div>
				{detail ? <PreviewCardDescription>{detail}</PreviewCardDescription> : null}
				{prs.length > 0 ? <p className="sr-only">{t("pr.count", { count: prs.length })}</p> : null}
				{visiblePRs.map((pr) => {
					const status = compactPRStatus(pr, t);
					const tone = prToneClasses[status.tone];
					return (
						<div key={`${pr.url}-${pr.number}`} className="flex min-w-0 items-center gap-1.5">
							<span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", tone.dot)} />
							<span className="ink-trim shrink-0 text-foreground tabular-nums">{t("pr.short")} #{pr.number}</span>
							<span className={cn("ink-trim min-w-0 truncate", tone.text)}>{status.label}</span>
						</div>
					);
				})}
				{hiddenPRCount > 0 ? <p className="ink-trim text-muted-foreground">{t("pr.checks.more", { count: hiddenPRCount })}</p> : null}
			</div>
		</PreviewCard>
	);
}

type SessionCardProps = {
	/** Opens the session through the same path as clicking the link itself. */
	onOpen?: (event: { metaKey: boolean; ctrlKey: boolean }) => void;
} & SessionLinkPreview;

export function SessionLinkPreviewCard({ href, sourceHostId, sourceKind, ...card }: {
	href: string;
	sourceHostId?: string;
	sourceKind?: "cloud";
} & SessionCardProps) {
	const canRead = useContext(QueryClientContext) !== undefined;
	const target = parseSessionLink(href);
	const source = useSessionLinkSource(sourceHostId, sourceKind);
	const workspace = target && !target.hostId ? source.workspaces.find((candidate) => candidate.id === target.projectId) : undefined;
	const session = workspace?.sessions.find((candidate) => candidate.id === target?.sessionId);
	if (target && !session && canRead && linkReachesElsewhere(target, sourceHostId)) return <SessionElsewhereCard target={target} source={source} {...card} />;
	return <SessionCard found={workspace && session ? { workspace, session } : undefined} source={source} {...card} />;
}

function SessionElsewhereCard({ target, source, ...card }: { target: SessionLinkTarget; source: SessionLinkSource } & SessionCardProps) {
	const found = useListedSession(target);
	const place = useLinkedPlaceState(target);
	return <SessionCard found={found} source={target.hostId ? place : source} {...card} />;
}

function SessionCard({ found, source, onOpen, side, align, detail }: { found?: ListedSession; source: Pick<SessionLinkSource, "isLoading" | "isError"> } & SessionCardProps) {
	const dismiss = useHoverCardDismiss();
	if (found) {
		// Pointer only: the card is portaled and closes when the link blurs, so the link is the keyboard path.
		return (
			<HoverCardContent
				collisionPadding={8}
				sideOffset={6}
				side={side}
				align={align}
				data-pointer-control={onOpen ? "" : undefined}
				className={cn(SESSION_CARD_CLASS, onOpen && "transition-colors hover:bg-accent")}
				onClick={onOpen ? (event) => {
					dismiss();
					onOpen(event);
				} : undefined}
			>
				<SessionCardBody session={found.session} workspace={found.workspace} detail={detail} />
			</HoverCardContent>
		);
	}
	if (source.isLoading) return <LoadingCard side={side} align={align} />;
	if (source.isError) return <ErrorCard side={side} align={align} />;
	return <UnavailableCard side={side} align={align} />;
}

/** A file's picture: a page, PDF or video from its cached snapshot, anything else drawn from the file. */
function ArtifactCardPicture({ row }: { row: ArtifactRow }) {
	return (
		<PreviewCardPicture>
			{isSnapshotPreview(row) ? <ArtifactSnapshotThumbnail row={row} size="16:10" /> : <ArtifactThumbnail excerpt row={row} />}
		</PreviewCardPicture>
	);
}

/** A file's card. Its type decides how it looks; the machine it is on only decides how it is read. */
function ArtifactCardBody({ artifact, session, hostId }: { artifact: SessionArtifact; session: WorkspaceSession; hostId?: string }) {
	const { t } = useTranslation();
	const row = sessionArtifactRow(session, artifact, hostId);
	const picture = hasArtifactPicture(row);
	const Icon = artifactFileIcon(row);
	const title = artifactTitle(artifact.name);
	const from = session.kind === "orchestrator" ? t("shell.orchestrator") : session.title;
	const facts = [artifactTypeLabel(t, row), picture || !artifact.size ? from : formatBytes(artifact.size), formatTimeCompact(artifact.updatedAt)];
	return (
		<PreviewCard
			role="status"
			aria-label={title}
			picture={picture ? <ArtifactCardPicture key={artifact.updatedAt} row={row} /> : null}
			icon={<Icon aria-hidden="true" />}
			title={title}
			meta={facts.filter(Boolean).join(" · ")}
		/>
	);
}

/** The artifact hover preview for an artifact already in hand (e.g. a board card row). */
export function ArtifactPreviewCard({ artifact, session }: { artifact: SessionArtifact; session: WorkspaceSession }) {
	return (
		// React bubbles portal clicks through the component tree, so stop them
		// before they reach a clickable parent such as the board card.
		<PreviewCardContent onClick={(event) => event.stopPropagation()}>
			<ArtifactCardBody artifact={artifact} session={session} />
		</PreviewCardContent>
	);
}

export function ArtifactLinkPreviewCard({
	href,
	sourceHostId,
	sourceKind,
}: {
	href: string;
	sourceHostId?: string;
	sourceKind?: "cloud";
}) {
	const { t } = useTranslation();
	const target = parseArtifactLink(href);
	const source = useSessionLinkSource(sourceHostId, sourceKind);
	const workspace = target ? source.workspaces.find((candidate) => candidate.id === target.projectId) : undefined;
	const session = workspace?.sessions.find((candidate) => candidate.id === target?.sessionId);
	const artifact = target ? artifactAtPath(session?.artifactFiles, target.path) : undefined;
	if (session && artifact) return (
		<PreviewCardContent>
			<ArtifactCardBody artifact={artifact} session={session} hostId={sourceHostId} />
		</PreviewCardContent>
	);
	if (session) return (
		<HoverCardContent collisionPadding={8} sideOffset={6} className="p-3">
			<p role="status" className="text-sm font-medium text-foreground">{t("artifactLink.unavailable")}</p>
		</HoverCardContent>
	);
	if (source.isLoading) return <LoadingCard />;
	if (source.isError) return <ErrorCard />;
	return <UnavailableCard />;
}
