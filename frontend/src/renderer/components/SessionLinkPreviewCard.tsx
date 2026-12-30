import { limitBoardPullRequests } from "@aoagents/product-ui";
import { BrowserIcon } from "./icons";
import { artifactTitle } from "../lib/artifacts";
import { artifactTypeLabel } from "./artifact-file-icon";
import { mediaCrossOrigin } from "../lib/file-media";
import { useContext, useMemo, useState, type ReactElement } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { FileText, Sheet } from "@/components/app-icons";
import { sessionArtifactFileQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { csvPreviewRows, tabularDelimiter } from "../lib/csv-preview";
import { formatTimeCompact } from "../lib/format-time";
import { clampPreviewText, parseMarkdownFrontmatter, stripMarkdownFrontmatter } from "../lib/markdown-frontmatter";
import { IMAGE_CHECKERBOARD, isRasterImagePath, isSvgPath } from "../lib/image-files";
import { cn } from "../lib/utils";
import { artifactAtPath } from "../../../../packages/shared/artifacts/deliverables";
import { linkReachesElsewhere, useListedSession, workspacePlace, type LinkedSessionLookup, type MissingSession } from "../lib/listed-session";
import { parseArtifactLink, parseSessionLink, type SessionLinkTarget } from "../lib/session-links";
import { getSessionStatusDotView, getSessionStatusView } from "../lib/session-presentation";
import { prCanMerge, prCardPresentation, prMergeRoute, sessionPRDisplaySummaries, type PRDisplayTone } from "../lib/pr-display";
import { useSessionLinkSource } from "../lib/use-session-link-navigation";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import { LOCAL_HOST } from "../lib/hosts";
import { isOrchestratorSession, isProjectBotWorkspace, worksOutOfSight, type SessionArtifact, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { AgentAvatar } from "./AgentAvatar";
import { BotMascot } from "./bots/BotMascot";
import { showsInV2 } from "./projectbots/ProjectBotsSidebar";
import { HoverCardContent, useHoverCardDismiss } from "./ui/hover-card";
import { Skeleton } from "./ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";

const prToneClasses = {
	neutral: { dot: "bg-status-idle", text: "text-muted-foreground" },
	passive: { dot: "bg-status-idle", text: "text-muted-foreground" },
	success: { dot: "bg-status-ready", text: "text-status-ready" },
	merged: { dot: "bg-status-merged", text: "text-status-merged" },
	review: { dot: "bg-status-in-review", text: "text-status-in-review" },
	warning: { dot: "bg-status-needs-you", text: "text-status-needs-you" },
	error: { dot: "bg-destructive", text: "text-destructive" },
} as const;

// Time phrase comes from formatTimeCompact (appI18n catalogs), not Intl locale
// resolution, so the card never leaks the OS language into the app UI.
function relativeTime(timestamp: string | undefined, format: (key: "shell.updatedAt", values?: Record<string, unknown>) => string): string {
	if (!timestamp) return "";
	return format("shell.updatedAt", { time: formatTimeCompact(timestamp) });
}

const SESSION_CARD_CLASS = "w-64 max-h-48 overflow-y-auto p-2";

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
		<HoverCardContent collisionPadding={8} sideOffset={6} side={side} align={align} className={SESSION_CARD_CLASS}>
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
		<HoverCardContent collisionPadding={8} sideOffset={6} side={side} align={align} className={SESSION_CARD_CLASS}>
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
		<HoverCardContent collisionPadding={8} sideOffset={6} side={side} align={align} className={SESSION_CARD_CLASS}>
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
		<div className="space-y-1.5" role="status" aria-label={`${session.title}, ${status}`}>
			<div className="flex min-w-0 items-start gap-2">
				{bot
					? <BotMascot color={bot.color} className="size-6 shrink-0" />
					: <AgentAvatar provider={session.provider} className="size-6 shrink-0" />}
				<div className="min-w-0 flex-1">
					<div className="flex min-w-0 items-baseline gap-1.5">
						<p className="min-w-0 truncate text-xs font-semibold text-foreground">{session.title}</p>
						<span className="shrink-0 font-mono text-caption text-muted-foreground">#{session.id.slice(-3)}</span>
					</div>
					<p className="truncate text-caption text-muted-foreground">{session.workspaceName}</p>
				</div>
			</div>
			<div className="flex items-center gap-1.5 text-xs">
				<span aria-hidden="true" className={statusDot(session, orchestratorV2)} />
				<span className="min-w-0 truncate font-medium text-popover-foreground">{status}</span>
				<span className="ml-auto shrink-0 text-xs text-muted-foreground">{relativeTime(session.updatedAt, t)}</span>
			</div>
			{detail ? <p className="line-clamp-2 text-xs leading-[1.45] text-muted-foreground">{detail}</p> : null}
			{prs.length > 0 && (
				<div className="border-t border-border pt-1.5">
					<p className="sr-only">{t("pr.count", { count: prs.length })}</p>
					<div className="space-y-1">
						{visiblePRs.map((pr) => {
							const status = compactPRStatus(pr, t);
							const tone = prToneClasses[status.tone];
							return (
								<div key={`${pr.url}-${pr.number}`} className="flex min-h-5 items-center gap-1.5 text-xs">
									<span className="font-mono font-semibold text-popover-foreground">{t("pr.short")} #{pr.number}</span>
									<span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", tone.dot)} />
									<span className={cn("truncate", tone.text)}>{status.label}</span>
								</div>
							);
						})}
						{hiddenPRCount > 0 && (
							<p className="text-caption text-muted-foreground">
								{t("pr.checks.more", { count: hiddenPRCount })}
							</p>
						)}
					</div>
				</div>
			)}
		</div>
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

const ARTIFACT_EXCERPT_CHARS = 480;
const MARKDOWN_PREVIEW_CHARS = 1500;
const TABLE_PREVIEW_ROWS = 6;
const TABLE_PREVIEW_COLUMNS = 4;
// The page renders at PAGE_PREVIEW_WIDTH and is scaled to the card's 296px content width.
const PAGE_PREVIEW_WIDTH = 1000;
const PAGE_PREVIEW_HEIGHT = 625;
const PAGE_PREVIEW_SCALE = 296 / PAGE_PREVIEW_WIDTH;

/** The leading readable text of an artifact, for a hover preview. */
export function artifactExcerpt(kind: SessionArtifact["kind"], content: string): string {
	let text = content;
	if (kind === "html") {
		const document = new DOMParser().parseFromString(content, "text/html");
		for (const node of document.querySelectorAll("script, style, noscript, template")) node.remove();
		const title = document.title.trim();
		const body = (document.body?.textContent ?? "").replace(/\s+/g, " ").trim();
		text = title && !body.startsWith(title) ? `${title}\n${body}` : body;
	} else if (kind === "markdown") {
		text = stripMarkdownFrontmatter(content);
	}
	text = text.trim();
	return text.length > ARTIFACT_EXCERPT_CHARS ? `${text.slice(0, ARTIFACT_EXCERPT_CHARS).trimEnd()}…` : text;
}

/** A Markdown artifact's body without frontmatter, cut at a line break near the preview limit. */
export function markdownPreviewSource(content: string): string {
	const body = stripMarkdownFrontmatter(content).trim();
	if (body.length <= MARKDOWN_PREVIEW_CHARS) return body;
	const cut = body.lastIndexOf("\n", MARKDOWN_PREVIEW_CHARS);
	return body.slice(0, cut > 0 ? cut : MARKDOWN_PREVIEW_CHARS).trimEnd();
}

const MARKDOWN_PREVIEW_ELEMENTS = ["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li", "blockquote", "pre", "code", "strong", "em", "del", "a", "img", "br", "hr"];
const MARKDOWN_PREVIEW_HEADING = "mt-1.5 text-xs font-semibold text-foreground first:mt-0";
const MARKDOWN_PREVIEW_COMPONENTS: Components = {
	h1: ({ children }) => <p className={cn(MARKDOWN_PREVIEW_HEADING, "text-sm")}>{children}</p>,
	h2: ({ children }) => <p className={MARKDOWN_PREVIEW_HEADING}>{children}</p>,
	h3: ({ children }) => <p className={MARKDOWN_PREVIEW_HEADING}>{children}</p>,
	h4: ({ children }) => <p className={MARKDOWN_PREVIEW_HEADING}>{children}</p>,
	h5: ({ children }) => <p className={MARKDOWN_PREVIEW_HEADING}>{children}</p>,
	h6: ({ children }) => <p className={MARKDOWN_PREVIEW_HEADING}>{children}</p>,
	p: ({ children }) => <p className="mt-1 break-words first:mt-0">{children}</p>,
	ul: ({ children }) => <ul className="mt-1 list-disc space-y-0.5 pl-4 first:mt-0">{children}</ul>,
	ol: ({ children, start }) => <ol start={start} className="mt-1 list-decimal space-y-0.5 pl-4 first:mt-0">{children}</ol>,
	blockquote: ({ children }) => <blockquote className="mt-1 border-l-2 border-border pl-2 text-muted-foreground first:mt-0">{children}</blockquote>,
	pre: ({ children }) => <pre className="mt-1 overflow-hidden rounded-sm bg-surface px-1.5 py-1 font-mono text-caption first:mt-0">{children}</pre>,
	code: ({ children }) => <code className="font-mono text-[0.95em] text-markdown-code">{children}</code>,
	a: ({ children }) => <span className="text-markdown-link">{children}</span>,
	img: ({ alt }) => <span className="text-muted-foreground">{alt}</span>,
	hr: () => <hr className="my-1.5 border-border" />,
};

/** A Markdown artifact's body, formatted compactly and with links and images inert. */
function ArtifactMarkdownPreview({ source, clamp }: { source: string; clamp: "short" | "tall" }) {
	return (
		<div className={cn("overflow-hidden text-xs leading-4 text-popover-foreground [mask-image:linear-gradient(to_bottom,black_70%,transparent)]", clamp === "short" ? "max-h-20" : "max-h-40")}>
			<Markdown allowedElements={MARKDOWN_PREVIEW_ELEMENTS} unwrapDisallowed remarkPlugins={[remarkGfm]} components={MARKDOWN_PREVIEW_COMPONENTS}>
				{source}
			</Markdown>
		</div>
	);
}

/** A scaled, non-interactive render of an HTML artifact on its own inline origin. */
function ArtifactPagePreview({ url, title }: { url: string; title: string }) {
	return (
		<div
			className="relative overflow-hidden rounded-sm border border-border bg-background"
			style={{ height: PAGE_PREVIEW_HEIGHT * PAGE_PREVIEW_SCALE }}
		>
			<iframe
				src={url}
				title={title}
				sandbox="allow-scripts allow-same-origin"
				tabIndex={-1}
				aria-hidden="true"
				className="pointer-events-none absolute left-0 top-0 origin-top-left border-0"
				style={{ width: PAGE_PREVIEW_WIDTH, height: PAGE_PREVIEW_HEIGHT, transform: `scale(${PAGE_PREVIEW_SCALE})` }}
			/>
		</div>
	);
}

/** An image artifact, fit inside the card. Its update time keys the URL so a rewrite refetches. */
function ArtifactImagePreview({ rawUrl, name, updatedAt }: { rawUrl: string; name: string; updatedAt: string }) {
	const { t } = useTranslation();
	const src = useMemo(() => {
		try {
			const url = new URL(rawUrl);
			url.searchParams.set("v", updatedAt);
			return url.toString();
		} catch {
			return rawUrl;
		}
	}, [rawUrl, updatedAt]);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	if (failedSrc === src) return <p className="text-xs text-muted-foreground">{t("artifactLink.noPreview")}</p>;
	return (
		<div className="grid max-h-40 place-items-center overflow-hidden rounded-sm text-passive" style={{ background: IMAGE_CHECKERBOARD }}>
			<img crossOrigin={mediaCrossOrigin(src)} alt={name} className="max-h-40 max-w-full object-contain" onError={() => setFailedSrc(src)} src={src} />
		</div>
	);
}

function ArtifactTablePreview({ rows }: { rows: string[][] }) {
	const [header = [], ...body] = rows;
	return (
		<Table className="table-fixed text-xs">
			<TableHeader>
				<TableRow className="hover:bg-transparent">
					{header.map((cell, column) => <TableHead key={column} className="h-6 truncate px-1.5">{cell}</TableHead>)}
				</TableRow>
			</TableHeader>
			<TableBody>
				{body.map((row, index) => (
					<TableRow key={index} className="hover:bg-transparent">
						{header.map((_, column) => <TableCell key={column} className="truncate px-1.5 py-1 text-popover-foreground">{row[column] ?? ""}</TableCell>)}
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

function ArtifactContentPreview({ artifact, session, remote }: { artifact: SessionArtifact; session: WorkspaceSession; remote: boolean }) {
	const { t } = useTranslation();
	// The frame allows same-origin, which is only safe on the dedicated inline artifact
	// origin. A remote host's page URL carries a proxy capability token the page could
	// read, so a remote or Cloud session shows the text excerpt instead.
	const page = artifact.kind === "html" && !remote && artifact.inlineUrl && isInlineArtifactUrl(artifact.inlineUrl) ? artifact.inlineUrl : undefined;
	// The raw route serves an SVG as image/svg+xml, and an <img> runs none of its scripts.
	const image = artifact.rawUrl && (isRasterImagePath(artifact.path) || isSvgPath(artifact.path)) ? artifact.rawUrl : undefined;
	const file = useQuery({ ...sessionArtifactFileQueryOptions(session.id, artifact.path, artifact.rawUrl), enabled: Boolean(artifact.rawUrl) && !page && !image, staleTime: 30_000 });
	if (page) return <ArtifactPagePreview url={page} title={artifact.name} />;
	if (image) return <ArtifactImagePreview name={artifactTitle(artifact.name)} rawUrl={image} updatedAt={artifact.updatedAt} />;
	if (file.isLoading) return <div className="space-y-1.5"><Skeleton className="h-2.5 w-full" /><Skeleton className="h-2.5 w-5/6" /><Skeleton className="h-2.5 w-2/3" /></div>;
	const content = file.data && !file.data.binary ? file.data.content : "";
	const delimiter = tabularDelimiter(artifact.path);
	const rows = content && delimiter ? csvPreviewRows(content, delimiter, TABLE_PREVIEW_ROWS, TABLE_PREVIEW_COLUMNS) : [];
	if (rows.length > 0) return <ArtifactTablePreview rows={rows} />;
	const frontmatter = artifact.kind === "markdown" && content ? parseMarkdownFrontmatter(content) : undefined;
	const title = frontmatter?.name ? clampPreviewText(frontmatter.name) : undefined;
	const description = frontmatter?.description ? clampPreviewText(frontmatter.description) : undefined;
	const markdown = artifact.kind === "markdown" && content ? markdownPreviewSource(content) : "";
	const excerpt = content && !markdown ? artifactExcerpt(artifact.kind, content) : "";
	if (!title && !description && !markdown && !excerpt) return <p className="text-xs text-muted-foreground">{t("artifactLink.noPreview")}</p>;
	return (
		<div className="space-y-1.5">
			{title || description ? (
				<div className="space-y-0.5">
					{title ? <p className="truncate text-xs font-semibold text-foreground">{title}</p> : null}
					{description ? <p className="line-clamp-4 break-words text-xs leading-4 text-muted-foreground">{description}</p> : null}
				</div>
			) : null}
			{markdown ? <ArtifactMarkdownPreview source={markdown} clamp={title || description ? "short" : "tall"} /> : null}
			{excerpt ? (
				<p className={cn("whitespace-pre-wrap break-words text-xs leading-4 text-popover-foreground", title || description ? "line-clamp-3" : "line-clamp-6", artifact.kind === "file" && "font-mono")}>{excerpt}</p>
			) : null}
		</div>
	);
}

function ArtifactCardBody({ artifact, session, remote }: { artifact: SessionArtifact; session: WorkspaceSession; remote: boolean }) {
	const { t } = useTranslation();
	const Icon = artifact.kind === "html" ? BrowserIcon : tabularDelimiter(artifact.path) ? Sheet : FileText;
	const author = session.kind === "orchestrator" ? t("shell.orchestrator") : session.title;
	return (
		<div className="space-y-2" role="status" aria-label={artifactTitle(artifact.name)}>
			<div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5">
				<Icon aria-hidden="true" className="size-icon-sm text-muted-foreground" />
				<p className="truncate text-sm font-semibold text-foreground">{artifactTitle(artifact.name)}</p>
				<span className="shrink-0 text-xs text-muted-foreground">{relativeTime(artifact.updatedAt, t)}</span>
				<p className="col-start-2 col-end-4 truncate text-xs text-muted-foreground">
					{artifactTypeLabel(t, artifact)} · <span>{author}{author !== session.id ? <span> · {session.id}</span> : null}</span>
				</p>
			</div>
			<div className="border-t border-border pt-2">
				<ArtifactContentPreview artifact={artifact} session={session} remote={remote} />
			</div>
		</div>
	);
}

/** The artifact hover preview for an artifact already in hand (e.g. a board card row). */
export function ArtifactPreviewCard({ artifact, session }: { artifact: SessionArtifact; session: WorkspaceSession }) {
	return (
		// React bubbles portal clicks through the component tree, so stop them
		// before they reach a clickable parent such as the board card.
		<HoverCardContent collisionPadding={8} sideOffset={6} className="w-80 p-3" onClick={(event) => event.stopPropagation()}>
			<ArtifactCardBody artifact={artifact} session={session} remote={Boolean(session.cloud || (session.hostId && session.hostId !== LOCAL_HOST))} />
		</HoverCardContent>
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
				const remote = workspacePlace(found.workspace) !== LOCAL_HOST
					|| Boolean(own && (sourceKind === "cloud" || (sourceHostId && sourceHostId !== LOCAL_HOST)));
				return (
					<HoverCardContent collisionPadding={8} sideOffset={6} className="w-80 p-3">
						<ArtifactCardBody artifact={artifact} session={found.session} remote={remote} />
					</HoverCardContent>
				);
			}}
		</LinkedSessionCard>
	);
}
