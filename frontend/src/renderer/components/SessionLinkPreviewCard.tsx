import { limitBoardPullRequests } from "@aoagents/product-ui";
import { hasArtifactPicture, isSnapshotPreview } from "../lib/artifact-preview";
import { artifactTitle, sessionArtifactRow, type ArtifactRow } from "../lib/artifacts";
import { artifactFileIcon, artifactTypeLabel } from "./artifact-file-icon";
import { useContext, useMemo, type ReactElement } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { formatTimeCompact } from "../lib/format-time";
import { cn } from "../lib/utils";
import { artifactAtPath } from "../../../../packages/shared/artifacts/deliverables";
import { linkReachesElsewhere, useListedSession, type LinkedSessionLookup, type MissingSession } from "../lib/listed-session";
import { parseArtifactLink, parseSessionLink, type SessionLinkTarget } from "../lib/session-links";
import { getSessionStatusDotView, getSessionStatusView } from "../lib/session-presentation";
import { prCanMerge, prCardPresentation, prMergeRoute, sessionPRDisplaySummaries, type PRDisplayTone } from "../lib/pr-display";
import { useSessionLinkSource } from "../lib/use-session-link-navigation";
import { isOrchestratorSession, isProjectBotWorkspace, worksOutOfSight, type SessionArtifact, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { AgentAvatar } from "./AgentAvatar";
import { ArtifactSnapshotThumbnail } from "./ArtifactSnapshotThumbnail";
import { ArtifactThumbnail } from "./ArtifactThumbnail";
import { WithArtifactView } from "./WithArtifactView";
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

const MISSING_SESSION_REASONS = {
	unreachable: "deepLink.sessionHostUnavailable",
	ambiguous: "sessionLink.ambiguous",
	notThere: "sessionLink.notThere",
	notListed: "sessionLink.notListed",
} as const satisfies Record<MissingSession, string>;

function MissingSessionCard({ sessionId, missing, side, align }: { sessionId?: string; missing?: MissingSession } & CardPlacement) {
	const { t } = useTranslation();
	return (
		<HoverCardContent collisionPadding={8} sideOffset={6} side={side} align={align} className={SESSION_NOTE_CLASS}>
			<div role="status" className="space-y-0.5">
				<p className="text-xs font-medium text-foreground">{t(missing === "unreachable" ? "remote.notConnected" : "deepLink.sessionNotFound")}</p>
				{missing ? <p className="text-caption leading-4 text-muted-foreground">{t(MISSING_SESSION_REASONS[missing])}</p> : null}
				{sessionId ? <p className="break-all font-mono text-caption leading-4 text-muted-foreground">{sessionId}</p> : null}
			</div>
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

function NoSessionCard({ lookup, sessionId, side, align }: { lookup: CardLookup; sessionId?: string } & CardPlacement) {
	if (lookup.isLoading) return <LoadingCard side={side} align={align} />;
	if (lookup.isError) return <ErrorCard side={side} align={align} />;
	return <MissingSessionCard sessionId={sessionId} missing={lookup.missing} side={side} align={align} />;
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

type LinkOrigin = { sourceHostId?: string; sourceKind?: "cloud" };
/** `own` is set when the session comes from the chat's own list. */
type CardLookup = Pick<LinkedSessionLookup, "found" | "isLoading" | "isError"> & { missing?: MissingSession; own?: boolean };

/** Finds a link's session in its chat's own list, then in every other list the sidebar keeps. */
function LinkedSessionCard({ target, sourceHostId, sourceKind, children }: { target?: SessionLinkTarget; children: (lookup: CardLookup) => ReactElement } & LinkOrigin) {
	const canRead = useContext(QueryClientContext) !== undefined;
	const { workspaces, ready, isLoading, isError } = useSessionLinkSource(sourceHostId, sourceKind);
	const workspace = target && !target.hostId ? workspaces.find((candidate) => candidate.id === target.projectId) : undefined;
	const session = workspace?.sessions.find((candidate) => candidate.id === target?.sessionId);
	if (workspace && session) return children({ found: { workspace, session }, own: true, isLoading: false, isError: false });
	if (target && canRead && linkReachesElsewhere(target, ready)) return <SessionElsewhereCard target={target}>{children}</SessionElsewhereCard>;
	return children({ missing: target && !ready ? "unreachable" : undefined, isLoading, isError });
}

function SessionElsewhereCard({ target, children }: { target: SessionLinkTarget; children: (lookup: CardLookup) => ReactElement }) {
	return children(useListedSession(target));
}

export function SessionLinkPreviewCard({ href, sourceHostId, sourceKind, ...card }: { href: string } & LinkOrigin & SessionCardProps) {
	const target = parseSessionLink(href);
	return (
		<LinkedSessionCard target={target} sourceHostId={sourceHostId} sourceKind={sourceKind}>
			{(lookup) => <SessionCard lookup={lookup} sessionId={target?.sessionId} {...card} />}
		</LinkedSessionCard>
	);
}

function SessionCard({ lookup, sessionId, onOpen, side, align, detail }: { lookup: CardLookup; sessionId?: string } & SessionCardProps) {
	const { found } = lookup;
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
	return <NoSessionCard lookup={lookup} sessionId={sessionId} side={side} align={align} />;
}

/** A file's picture: a page, PDF or video from its cached snapshot, anything else drawn from the file. */
function ArtifactCardPicture({ row }: { row: ArtifactRow }) {
	return (
		<PreviewCardPicture>
			{isSnapshotPreview(row) ? <ArtifactSnapshotThumbnail row={row} size="16:10" /> : <WithArtifactView row={row}>{(view) => <ArtifactThumbnail excerpt row={row} view={view} />}</WithArtifactView>}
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

export function ArtifactLinkPreviewCard({ href, sourceHostId, sourceKind }: { href: string } & LinkOrigin) {
	const { t } = useTranslation();
	const target = parseArtifactLink(href);
	return (
		<LinkedSessionCard target={target} sourceHostId={sourceHostId} sourceKind={sourceKind}>
			{(lookup) => {
				const { found, own } = lookup;
				if (!found || !target) return <NoSessionCard lookup={lookup} sessionId={target?.sessionId} />;
				const artifact = artifactAtPath(found.session.artifactFiles, target.path);
				if (!artifact) return (
					<HoverCardContent collisionPadding={8} sideOffset={6} className="p-3">
						<p role="status" className="text-sm font-medium text-foreground">{t("artifactLink.unavailable")}</p>
					</HoverCardContent>
				);
				return (
					<PreviewCardContent>
						<ArtifactCardBody artifact={artifact} session={found.session} hostId={own ? sourceHostId : found.workspace.hostId} />
					</PreviewCardContent>
				);
			}}
		</LinkedSessionCard>
	);
}
