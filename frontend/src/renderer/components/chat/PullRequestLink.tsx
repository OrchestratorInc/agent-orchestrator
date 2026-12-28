import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { Check, CircleDashed, GitPullRequest, X } from "@/components/app-icons";
import { useLinkPreview } from "../../hooks/useLinkPreview";
import { ChatPROwners, usePullRequestCardPreview, usePullRequestPreview, type PullRequestPreview } from "../../hooks/usePullRequestPreview";
import { openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { labelForHost } from "../../lib/host-clients";
import { sessionUiKey } from "../../lib/hosts";
import { isPullRequestLink } from "../../lib/link-preload";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { focusShownSessionPane } from "../../lib/session-pane-target";
import { getSessionRowIndicator } from "../../lib/session-presentation";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import type { WorkspaceSession } from "../../types/workspace";
import { AgentAvatar } from "../AgentAvatar";
import { CloudMark } from "../CloudMark";
import { LinkPreviewCardLoading, LinkPreviewHoverCard } from "../LinkPreviewCard";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "../NavRowHighlight";
import { prStateIcon } from "../PRPills";
import { SessionStatusDot } from "../SessionRowStatus";
import { Badge } from "../ui/badge";
import { HoverCardContent } from "../ui/hover-card";
import { Pressable } from "../ui/pressable";
import type { TurnPullRequest } from "./activity-action";

/** owner/name and number of a plain github.com pull request URL. */
export function parsePullRequestLink(href: string): { repo: string; number: number } | undefined {
	if (!isPullRequestLink(href)) return undefined;
	const [owner, name, , number] = new URL(href).pathname.split("/").filter(Boolean);
	return { repo: `${owner}/${name}`, number: Number(number) };
}

/**
 * What a pull request link's chip says, when its text only names the PR: the
 * URL itself, "#12", "PR #12" or "owner/name#12" for that same PR. A link the
 * writer put their own words on stays a text link. The repository shows only
 * when the text named it.
 */
export function pullRequestChipLabel(href: string, text: string): { repo?: string; number: number } | undefined {
	const link = parsePullRequestLink(href);
	if (!link) return undefined;
	const label = text.trim();
	if (label.replace(/\/$/, "") === href.replace(/\/$/, "")) return { number: link.number };
	const ref = /^(?:PR\s*)?#(\d+)$/i.exec(label);
	if (ref) return Number(ref[1]) === link.number ? { number: link.number } : undefined;
	const repoRef = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(label);
	if (repoRef && repoRef[1]!.toLowerCase() === link.repo.toLowerCase() && Number(repoRef[2]) === link.number) {
		return { repo: repoRef[1], number: link.number };
	}
	return undefined;
}

/** GitHub's mark, in the text colour: the site's own icon for a PR whose state is not known yet. */
function GitHubMark({ className }: { className?: string }) {
	return (
		<svg viewBox="0 0 16 16" aria-hidden="true" className={className}>
			<path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
		</svg>
	);
}

/**
 * A PR state's icon and colour in a chat. A draft uses the muted text colour
 * rather than the passive one the PR panel uses: at chip size on the chip's
 * fill, passive grey all but disappears.
 */
function chatPrState(state: PullRequestPreview["state"]) {
	const base = prStateIcon[state];
	return state === "draft" ? { ...base, className: "text-muted-foreground" } : base;
}

/**
 * The chip's look; the anchor itself is the chat's link. Its label sits on the
 * line's own baseline, as a file chip's does, so the chip stays centred on the
 * text at any chat font size; only the icon is centred in the box. The corners
 * match the file and inline-code chips.
 */
export const PULL_REQUEST_CHIP_CLASS = "inline-flex h-5 items-baseline gap-1 rounded bg-interactive-active px-1.5 text-control font-medium leading-5 whitespace-nowrap text-foreground tabular-nums no-underline transition-colors hover:bg-[color-mix(in_oklch,var(--color-text-primary)_11%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring";

/**
 * A pull request link's chip: its state icon and number, or GitHub's mark
 * until the state is known (or when it cannot be read). Reads only what the
 * on-screen preload or a hover card put in the cache.
 */
export function PullRequestChipContent({ href, repo, number }: { href: string; repo?: string; number: number }) {
	const { t } = useTranslation();
	const { data } = usePullRequestPreview(href, false);
	const state = data ? chatPrState(data.state) : undefined;
	const Icon = state?.icon;
	return (
		<>
			{Icon ? <Icon aria-hidden="true" className={cn("size-icon-sm shrink-0 self-center", state.className)} /> : <GitHubMark className="size-icon-sm shrink-0 self-center text-foreground" />}
			{repo ? <span className="font-normal text-muted-foreground">{repo}</span> : null}
			<span>#{number}</span>
			{data ? <span className="sr-only">, {t(`pr.state.${data.state}`)}</span> : null}
		</>
	);
}

/**
 * What a turn's pull request card says: its state icon, its title, and what the
 * turn did with it. Reads only what is already cached, as the chip does; until
 * then it names the PR as the daemon recorded it.
 */
export function TurnPullRequestContent({ pullRequest }: { pullRequest: TurnPullRequest }) {
	const { t } = useTranslation();
	const { data } = usePullRequestPreview(pullRequest.url, false);
	const state = data ? chatPrState(data.state) : undefined;
	const Icon = state?.icon ?? GitPullRequest;
	const title = data?.title || pullRequest.title;
	return (
		<>
			<Icon aria-hidden="true" className={cn("size-icon-sm shrink-0", state?.className ?? "text-muted-foreground")} />
			<span className="flex min-w-0 flex-1 flex-col">
				{title ? <span className="truncate text-xs font-medium leading-4 text-foreground">{title}</span> : null}
				<span className="flex min-w-0 items-center gap-2 text-caption leading-4 tabular-nums">
					<span className="min-w-0 flex-1 truncate text-passive">
						#{pullRequest.number} · {t(`chat.turnPullRequest.${pullRequest.action}`)}
						{data ? <span className="sr-only">, {t(`pr.state.${data.state}`)}</span> : null}
					</span>
					{data && (data.additions > 0 || data.deletions > 0) ? (
						<span className="shrink-0 font-mono">
							<span className="text-success">+{data.additions}</span>{" "}
							<span className="text-destructive">&minus;{data.deletions}</span>
						</span>
					) : null}
				</span>
			</span>
		</>
	);
}

const CHECKS = {
	passing: { icon: Check, className: "text-success", labelKey: "pr.card.checksPassing" },
	failing: { icon: X, className: "text-error", labelKey: "pr.card.checksFailing" },
	pending: { icon: CircleDashed, className: "text-muted-foreground", labelKey: "pr.card.checksPending" },
} as const;

/** The sessions that claimed the PR, each a row that opens it, drawn as the sidebar draws them. */
function PullRequestClaimants({ sessions }: { sessions: readonly WorkspaceSession[] }) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	return (
		<div className="mt-1 flex min-w-0 flex-col border-t border-border pt-2" data-pr-preview-sessions="">
			<span className="pb-1 text-caption leading-4 text-passive">{t("shell.sessions")}</span>
			{sessions.map((session) => {
				const cloud = Boolean(session.cloud);
				const hostLabel = session.hostId && !cloud ? (labelForHost(session.hostId) ?? session.hostId) : undefined;
				return (
					<Pressable
						aria-label={t("shell.openSession", { title: [session.title, hostLabel, cloud ? t("shell.cloudProjectBadge") : undefined].filter(Boolean).join(" · ") })}
						className={cn("-mx-1.5 flex h-7 min-w-0 items-center rounded-lg pr-1.5 text-sm text-foreground", NAV_ROW_HIGHLIGHT_HOST_CLASS)}
						data-pr-preview-session={sessionUiKey(session.id, session.hostId)}
						key={sessionUiKey(session.id, session.hostId)}
						onClick={() => {
							if (!focusShownSessionPane(session)) navigateToSession(session.workspaceId, session.id, session.hostId);
						}}
					>
						<NavRowHighlight />
						<SessionStatusDot indicator={getSessionRowIndicator(session)} session={session} />
						<span className="relative z-1 flex min-w-0 flex-1 items-center gap-1.5">
							<span className="min-w-0 flex-1 truncate">{session.title}</span>
							{hostLabel ? (
								<Badge className="min-w-0 max-w-1/2 shrink justify-start" size="sm" variant="outline">
									<span className="truncate">{hostLabel}</span>
								</Badge>
							) : null}
							{cloud ? <CloudMark /> : null}
							<AgentAvatar className="size-icon-sm! shrink-0" decorative provider={session.provider} />
						</span>
					</Pressable>
				);
			})}
		</div>
	);
}

function PullRequestCard({ url, preview, claimants, onBrowserOpen }: { url: string; preview: PullRequestPreview; claimants: readonly WorkspaceSession[]; onBrowserOpen?: (url: string) => void }) {
	const { t, i18n } = useTranslation();
	const state = chatPrState(preview.state);
	const StateIcon = state.icon;
	const checks = preview.checks ? CHECKS[preview.checks] : undefined;
	const ChecksIcon = checks?.icon;
	const when = preview.stateChangedAt ? formatRelativeTime(preview.stateChangedAt, new Date(), i18n.language) : "";
	const open = (event: React.MouseEvent<HTMLAnchorElement>) => {
		event.preventDefault();
		if (onBrowserOpen && !event.ctrlKey && !event.metaKey && !event.altKey) onBrowserOpen(url);
		else void openLinkInSystemBrowser(url);
	};
	const showDiff = preview.additions > 0 || preview.deletions > 0 || preview.changedFiles > 0;
	return (
		<div data-testid="pr-preview-card" className="flex flex-col gap-1.5 px-3 py-2.5">
			<div className="flex items-center gap-1.5 text-caption leading-4 text-muted-foreground">
				<GitHubMark className="size-icon-sm shrink-0 text-foreground" />
				<a href={url} onClick={open} className="min-w-0 truncate hover:underline focus-visible:underline">{preview.repo}</a>
			</div>
			{preview.title ? (
				<a href={url} onClick={open} className="line-clamp-2 text-sm font-medium leading-5 text-popover-foreground hover:underline focus-visible:underline">
					{preview.title}
				</a>
			) : null}
			<div className="flex min-w-0 items-center gap-1.5 text-caption leading-4 text-muted-foreground tabular-nums">
				<StateIcon aria-hidden="true" className={cn("size-icon-sm shrink-0", state.className)} />
				<span className={state.className}>{t(`prLink.state.${preview.state}`)}</span>
				<span aria-hidden="true">·</span>
				<span>#{preview.number}</span>
				{when ? (
					<>
						<span aria-hidden="true">·</span>
						<span className="truncate">{when}</span>
					</>
				) : null}
			</div>
			{preview.sourceBranch && preview.targetBranch ? (
				<div className="truncate font-mono text-caption leading-4 text-muted-foreground">
					{preview.sourceBranch} → {preview.targetBranch}
				</div>
			) : null}
			{checks || showDiff ? (
				<div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-2 text-caption leading-4 text-muted-foreground tabular-nums">
					{checks && ChecksIcon ? (
						<span className="flex min-w-0 items-center gap-1.5">
							<ChecksIcon aria-hidden="true" className={cn("size-icon-sm shrink-0", checks.className)} />
							<span className="truncate">{t(checks.labelKey)}</span>
						</span>
					) : <span />}
					{showDiff ? (
						<span className="shrink-0">
							<span className="text-success">+{preview.additions}</span>{" "}
							<span className="text-error">−{preview.deletions}</span>
							{" · "}
							{t("prLink.files", { count: preview.changedFiles })}
						</span>
					) : null}
				</div>
			) : null}
			{claimants.length > 0 ? <PullRequestClaimants sessions={claimants} /> : null}
		</div>
	);
}

/**
 * The hover card for any GitHub pull request link in a chat. When the daemon
 * cannot read the PR (no GitHub account, no access, or it does not exist), it
 * shows the page's own preview, as any other web link does.
 */
export function PullRequestHoverCard({ url, onBrowserOpen }: { url: string; onBrowserOpen?: (url: string) => void }) {
	const query = usePullRequestCardPreview(url);
	const claimants = useContext(ChatPROwners)?.claimantsOf(url) ?? [];
	const unreadable = !query.data && query.isError;
	const pageQuery = useLinkPreview(url, unreadable);
	if (unreadable) return <LinkPreviewHoverCard url={url} query={pageQuery} onBrowserOpen={onBrowserOpen} />;
	return (
		<HoverCardContent collisionPadding={8} className="w-80">
			{query.data ? (
				<PullRequestCard url={url} preview={query.data} claimants={claimants} onBrowserOpen={onBrowserOpen} />
			) : (
				<LinkPreviewCardLoading url={url} />
			)}
		</HoverCardContent>
	);
}
